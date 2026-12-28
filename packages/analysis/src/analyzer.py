"""Covise code analyzer: extracts facts from the user's Python code, never judges them.

Reads JSON on stdin: {"root": "...", "services": [{"id": "api", "dir": "services/api"}]}.
Writes JSON on stdout: per service, every file under app/ that was parsed, the routes it
serves, the generated names it uses (gen.deps, gen.resources, gen.messaging), the HTTP
calls it makes through generated clients, the clients or drivers it creates itself, and
its module-level functions. The code is only parsed, never imported or run.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import libcst as cst
from libcst.metadata import MetadataWrapper, PositionProvider, QualifiedNameProvider, ScopeProvider

VERSION = 2
HTTP_METHODS = {"get", "post", "put", "patch", "delete", "head", "options"}
ROUTE_METHODS = HTTP_METHODS | {"api_route"}

# Clients and drivers that bypass the connections Covise generates.
RAW = {
    "httpx.AsyncClient": "http",
    "httpx.Client": "http",
    "httpx.get": "http",
    "httpx.post": "http",
    "httpx.put": "http",
    "httpx.patch": "http",
    "httpx.delete": "http",
    "httpx.request": "http",
    "requests.get": "http",
    "requests.post": "http",
    "requests.put": "http",
    "requests.patch": "http",
    "requests.delete": "http",
    "requests.request": "http",
    "requests.Session": "http",
    "aiohttp.ClientSession": "http",
    "urllib.request.urlopen": "http",
    "asyncpg.connect": "sql",
    "asyncpg.create_pool": "sql",
    "psycopg.connect": "sql",
    "psycopg.AsyncConnection.connect": "sql",
    "psycopg2.connect": "sql",
    "sqlalchemy.create_engine": "sql",
    "sqlalchemy.ext.asyncio.create_async_engine": "sql",
    "redis.Redis": "redis",
    "redis.from_url": "redis",
    "redis.asyncio.Redis": "redis",
    "redis.asyncio.from_url": "redis",
    "boto3.client": "s3",
    "boto3.resource": "s3",
    "aioboto3.Session": "s3",
    "aio_pika.connect": "amqp",
    "aio_pika.connect_robust": "amqp",
    "pika.BlockingConnection": "amqp",
    "aiokafka.AIOKafkaProducer": "kafka",
    "aiokafka.AIOKafkaConsumer": "kafka",
    "kafka.KafkaProducer": "kafka",
    "kafka.KafkaConsumer": "kafka",
    "nats.connect": "nats",
    "pymongo.MongoClient": "mongo",
    "pymongo.AsyncMongoClient": "mongo",
    "motor.motor_asyncio.AsyncIOMotorClient": "mongo",
    "elasticsearch.Elasticsearch": "search",
    "elasticsearch.AsyncElasticsearch": "search",
    "cassandra.cluster.Cluster": "cql",
    "qdrant_client.QdrantClient": "vector",
    "qdrant_client.AsyncQdrantClient": "vector",
}
URL_KEYWORDS = {"url", "base_url", "dsn", "bootstrap_servers", "endpoint_url", "host"}

# Generated names that make a route check who is calling (gen/auth.py, re-exported by gen/deps.py).
AUTH_NAMES = {f"gen.{module}.{name}" for module in ("deps", "auth") for name in ("CurrentUser", "OptionalUser", "require_role")}
PUBLIC_MARKER = "covise: public"


def literal(node: cst.BaseExpression | None) -> str | None:
    """A string literal's value. f-string fields become {}; anything else is unknown."""
    if isinstance(node, cst.SimpleString):
        value = node.evaluated_value
        return value if isinstance(value, str) else None
    if isinstance(node, cst.ConcatenatedString):
        left, right = literal(node.left), literal(node.right)
        return left + right if left is not None and right is not None else None
    if isinstance(node, cst.FormattedString):
        out = []
        for part in node.parts:
            if isinstance(part, cst.FormattedStringText):
                out.append(part.value)
            else:
                out.append("{}")
        return "".join(out)
    return None


def stub_body(func: cst.FunctionDef) -> bool:
    """The handler stub Covise appends: a docstring and log.info("processing", ...)."""
    body = func.body
    if not isinstance(body, cst.IndentedBlock):
        return False
    statements = list(body.body)
    if statements and isinstance(statements[0], cst.SimpleStatementLine):
        first = statements[0].body[0]
        if isinstance(first, cst.Expr) and isinstance(first.value, (cst.SimpleString, cst.ConcatenatedString)):
            statements = statements[1:]
    if len(statements) != 1 or not isinstance(statements[0], cst.SimpleStatementLine):
        return False
    expr = statements[0].body[0]
    if not (isinstance(expr, cst.Expr) and isinstance(expr.value, cst.Call)):
        return False
    call = expr.value
    return (
        isinstance(call.func, cst.Attribute)
        and call.func.attr.value == "info"
        and bool(call.args)
        and literal(call.args[0].value) == "processing"
    )


def marked_public(func: cst.FunctionDef) -> bool:
    """A "# covise: public" comment on the lines above the route's decorators or its def."""
    lines = [*func.leading_lines, *func.lines_after_decorators]
    for decorator in func.decorators:
        lines += decorator.leading_lines
    return any(line.comment is not None and PUBLIC_MARKER in line.comment.value for line in lines)


class Visitor(cst.CSTVisitor):
    METADATA_DEPENDENCIES = (PositionProvider, QualifiedNameProvider, ScopeProvider)

    def __init__(self, file: str, out: dict[str, Any]) -> None:
        self.file = file
        self.out = out
        self.functions: list[str] = []
        self.params: list[dict[str, str]] = []
        self.routers: dict[str, str] = {}
        # Routers built with dependencies=[...]: they may check who is calling for every route.
        self.guarded_routers: set[str] = set()
        # Module-level names defined from the auth names: AdminUser = Annotated[User, require_role("admin")].
        self.auth_aliases: set[str] = set()

    # Helpers

    def line(self, node: cst.CSTNode) -> int:
        return self.get_metadata(PositionProvider, node).start.line

    def qualified(self, node: cst.CSTNode) -> set[str]:
        try:
            return {q.name for q in self.get_metadata(QualifiedNameProvider, node, set())}
        except KeyError:
            return set()

    def mentions_auth(self, node: cst.CSTNode) -> bool:
        """Whether an expression refers to CurrentUser, OptionalUser, require_role or an alias of one."""
        stack = [node]
        while stack:
            current = stack.pop()
            if isinstance(current, cst.Name) and current.value in self.auth_aliases:
                return True
            if isinstance(current, (cst.Name, cst.Attribute)) and self.qualified(current) & AUTH_NAMES:
                return True
            stack.extend(current.children)
        return False

    def function(self) -> str | None:
        """The top-level function (or method) the code is in: nested helpers count as their parent."""
        return self.functions[0] if self.functions else None

    def generated(self, node: cst.BaseExpression) -> str | None:
        """The generated name an expression refers to: gen.resources.resources.llm, or a
        parameter annotated with gen.deps.LlmClient."""
        for name in self.qualified(node):
            if name.startswith("gen."):
                return name
        if isinstance(node, cst.Name):
            for scope in reversed(self.params):
                if node.value in scope:
                    return scope[node.value]
        return None

    # Functions and their parameters' generated types

    def visit_FunctionDef(self, node: cst.FunctionDef) -> None:
        if not self.functions:
            self.out["functions"].append(
                {"name": node.name.value, "file": self.file, "line": self.line(node), "stub": stub_body(node)}
            )
        self.functions.append(node.name.value)
        params: dict[str, str] = {}
        for param in [*node.params.params, *node.params.kwonly_params, *node.params.posonly_params]:
            if param.annotation is None:
                continue
            for name in self.qualified(param.annotation.annotation):
                if name.startswith("gen.deps."):
                    params[param.name.value] = name
        self.params.append(params)
        for decorator in node.decorators:
            self.route(decorator.decorator, node)
        # A helper dependency that itself takes the user (async def get_admin(user: CurrentUser)) checks the caller.
        if len(self.functions) == 1 and not node.decorators and self.mentions_auth(node.params):
            self.auth_aliases.add(node.name.value)

    def visit_Expr(self, node: cst.Expr) -> None:
        # router.include_router(...) / app.include_router(...): routes come from elsewhere too.
        call = node.value
        if isinstance(call, cst.Call) and isinstance(call.func, cst.Attribute) and call.func.attr.value == "include_router":
            self.out["includes"].append({"file": self.file, "line": self.line(call), "function": self.function()})

    def leave_FunctionDef(self, node: cst.FunctionDef) -> None:
        self.functions.pop()
        self.params.pop()

    # Routers and routes

    def visit_Assign(self, node: cst.Assign) -> None:
        if not self.functions and self.mentions_auth(node.value):
            self.auth_aliases |= {t.target.value for t in node.targets if isinstance(t.target, cst.Name)}
        if not isinstance(node.value, cst.Call):
            return
        names = self.qualified(node.value.func)
        if not names & {"fastapi.APIRouter", "fastapi.FastAPI", "fastapi.routing.APIRouter"}:
            return
        prefix = ""
        for arg in node.value.args:
            if arg.keyword and arg.keyword.value in {"prefix", "root_path"}:
                prefix = literal(arg.value) or ""
        guarded = any(arg.keyword and arg.keyword.value == "dependencies" for arg in node.value.args)
        for target in node.targets:
            if isinstance(target.target, cst.Name):
                self.routers[target.target.value] = prefix
                if guarded:
                    self.guarded_routers.add(target.target.value)

    def visit_AnnAssign(self, node: cst.AnnAssign) -> None:
        if not self.functions and node.value is not None and self.mentions_auth(node.value):
            if isinstance(node.target, cst.Name):
                self.auth_aliases.add(node.target.value)

    def visit_TypeAlias(self, node: cst.TypeAlias) -> None:
        if self.mentions_auth(node.value):
            self.auth_aliases.add(node.name.value)

    def checks_caller(self, decorator: cst.Call, owner: str, func: cst.FunctionDef) -> bool:
        """A route that asks who is calling: a user parameter, or dependencies on it or its router.

        Dependencies on the route or router are trusted without looking inside: the check is
        conservative, warning only about routes that certainly check nothing.
        """
        if owner in self.guarded_routers:
            return True
        if any(arg.keyword and arg.keyword.value == "dependencies" for arg in decorator.args):
            return True
        params = [*func.params.params, *func.params.kwonly_params, *func.params.posonly_params]
        return any(
            (p.annotation is not None and self.mentions_auth(p.annotation.annotation))
            or (p.default is not None and self.mentions_auth(p.default))
            for p in params
        )


    def route(self, decorator: cst.BaseExpression, func: cst.FunctionDef) -> None:
        if not (isinstance(decorator, cst.Call) and isinstance(decorator.func, cst.Attribute)):
            return
        owner = decorator.func.value
        method = decorator.func.attr.value
        if not (isinstance(owner, cst.Name) and owner.value in self.routers and method in ROUTE_METHODS):
            return
        path = literal(decorator.args[0].value) if decorator.args and decorator.args[0].keyword is None else None
        for arg in decorator.args:
            if arg.keyword and arg.keyword.value == "path":
                path = literal(arg.value)
        methods = [method.upper()]
        if method == "api_route":
            methods = ["GET"]
            for arg in decorator.args:
                if arg.keyword and arg.keyword.value == "methods" and isinstance(arg.value, cst.List):
                    methods = [m.upper() for m in (literal(e.value) for e in arg.value.elements) if m]
        for m in methods:
            self.out["routes"].append(
                {
                    "method": m,
                    "path": path,
                    "prefix": self.routers[owner.value],
                    "function": func.name.value,
                    "file": self.file,
                    "line": self.line(decorator),
                    "auth": self.checks_caller(decorator, owner.value, func),
                    "public": marked_public(func),
                }
            )

    # Uses of generated names

    def visit_Name(self, node: cst.Name) -> None:
        self.use(node)

    def visit_Attribute(self, node: cst.Attribute) -> None:
        self.use(node)

    def use(self, node: cst.BaseExpression) -> None:
        for name in self.qualified(node):
            if name.startswith(("gen.deps.", "gen.resources.resources.", "gen.messaging.")):
                self.out["uses"].append({"name": name, "file": self.file, "line": self.line(node), "function": self.function()})

    # Calls: through generated clients, and around them

    def visit_Call(self, node: cst.Call) -> None:
        func = node.func
        if isinstance(func, cst.Attribute):
            target = self.generated(func.value)
            verb = func.attr.value
            if target and verb in HTTP_METHODS | {"request", "stream"}:
                args = [a for a in node.args if a.keyword is None]
                if verb in {"request", "stream"}:
                    method = literal(args[0].value) if args else None
                    path = literal(args[1].value) if len(args) > 1 else None
                else:
                    method = verb
                    path = literal(args[0].value) if args else None
                self.call(target, method, path, node)
                return
            # A saga step: ctx.call(resources.api, "POST", "/items")
            if verb == "call" and node.args:
                target = self.generated(node.args[0].value)
                if target:
                    args = [a for a in node.args if a.keyword is None]
                    method = literal(args[1].value) if len(args) > 1 else None
                    path = literal(args[2].value) if len(args) > 2 else None
                    self.call(target, method, path, node)
                    return
        for name in self.qualified(func):
            if name in RAW:
                url = None
                for arg in node.args:
                    if arg.keyword is None and url is None:
                        url = literal(arg.value)
                    elif arg.keyword and arg.keyword.value in URL_KEYWORDS:
                        url = literal(arg.value) or url
                self.out["raw"].append(
                    {
                        "kind": name,
                        "protocol": RAW[name],
                        "url": url,
                        "file": self.file,
                        "line": self.line(node),
                        "function": self.function(),
                    }
                )
                return

    def call(self, target: str, method: str | None, path: str | None, node: cst.Call) -> None:
        self.out["calls"].append(
            {
                "via": target,
                "method": method.upper() if method else None,
                "path": path,
                "file": self.file,
                "line": self.line(node),
                "function": self.function(),
            }
        )


def analyze_service(root: Path, service: dict[str, str]) -> dict[str, Any]:
    out: dict[str, Any] = {"files": [], "routes": [], "includes": [], "uses": [], "calls": [], "raw": [], "functions": []}
    base = root / service["dir"]
    app = base / "app"
    if not app.is_dir():
        return out
    for path in sorted(app.rglob("*.py")):
        rel = path.relative_to(base).as_posix()
        if any(part.startswith(".") or part == "__pycache__" for part in path.relative_to(app).parts):
            continue
        try:
            module = cst.parse_module(path.read_text(encoding="utf-8"))
        except (cst.ParserSyntaxError, UnicodeDecodeError) as error:
            message = str(error).strip().splitlines()[0] if str(error).strip() else type(error).__name__
            line = getattr(error, "raw_line", None)
            out["files"].append({"path": rel, "ok": False, "error": message, **({"line": line} if line else {})})
            continue
        # Module names as Python sees them from the service folder: app.handlers, app.routes.
        dotted = ".".join(path.relative_to(base).with_suffix("").parts)
        wrapper = MetadataWrapper(module, unsafe_skip_copy=True)
        file_out: dict[str, Any] = {"routes": [], "includes": [], "uses": [], "calls": [], "raw": [], "functions": []}
        wrapper.visit(Visitor(rel, file_out))
        for key, items in file_out.items():
            if key == "functions":
                out[key] += [{**f, "module": dotted} for f in items]
            else:
                out[key] += items
        out["files"].append({"path": rel, "ok": True})
    return out


def main() -> None:
    request = json.load(sys.stdin)
    root = Path(request["root"])
    result = {"version": VERSION, "libcst": cst_version(), "services": {}}
    for service in request["services"]:
        result["services"][service["id"]] = analyze_service(root, service)
    json.dump(result, sys.stdout)


def cst_version() -> str:
    try:
        from libcst._version import __version__

        return __version__
    except ImportError:
        return "unknown"


if __name__ == "__main__":
    main()
