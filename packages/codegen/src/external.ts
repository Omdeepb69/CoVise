import type { NormalizedNode, NormalizedSystem } from "@covise/core";
import { SERVICE_PORT } from "./connections.js";
import { GENERATED_HEADER } from "./naming.js";
import type { BlockOutput } from "./types.js";

const MOCK_IMAGE = "python:3.12-slim";

/**
 * A third-party API. In mock mode Covise runs a stand-in container under the block's
 * name, so callers reach it exactly as they would any service. In real mode nothing runs:
 * callers are pointed at the real base URL instead (see clientEnv).
 */
export function externalApiBlock(_: NormalizedSystem, node: NormalizedNode): BlockOutput {
  if (node.config.mode === "real") return { services: {}, files: [] };
  const scheme = node.config.authScheme;
  const authHeader = scheme === "bearer" ? "Authorization" : scheme === "header" ? String(node.config.authHeader) : "";
  return {
    files: [{ path: `infra/${node.id}/mock.py`, owner: "generated", content: mockPy(node) }],
    services: {
      [node.id]: {
        image: MOCK_IMAGE,
        command: ["python", "-u", "/srv/mock.py"],
        volumes: [`./infra/${node.id}/mock.py:/srv/mock.py:ro`],
        environment: {
          MOCK_NAME: node.id,
          MOCK_PORT: String(SERVICE_PORT),
          MOCK_LATENCY_MS: String(node.config.mockLatencyMs),
          MOCK_FAILURE_PERCENT: String(node.config.mockFailurePercent),
          MOCK_RATE_LIMIT_RPS: String(node.config.mockRateLimitRps),
          MOCK_AUTH_HEADER: authHeader,
        },
        healthcheck: {
          test: ["CMD", "python", "-c", `import urllib.request; urllib.request.urlopen("http://127.0.0.1:${SERVICE_PORT}/healthz", timeout=2)`],
          interval: "5s",
          timeout: "3s",
          retries: 10,
          start_period: "5s",
        },
        restart: "unless-stopped",
        labels: { "dev.covise.node": node.id, "dev.covise.type": node.type },
        deploy: { resources: { limits: { memory: "64m" } } },
      },
    },
  };
}

function mockPy(node: NormalizedNode): string {
  return `"""Local stand-in for ${node.id}, a third-party API.

${GENERATED_HEADER}

Answers like a generic JSON API, and like OpenAI's chat completions endpoint
(including streaming), with the latency, failure rate and rate limit set on the
block. Use it to see how your system behaves when a provider is slow, flaky or
throttling you, without paying for calls or needing a key. Switch the block to
real mode to call the actual API.
"""

import json
import os
import random
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

NAME = os.environ.get("MOCK_NAME", "external")
PORT = int(os.environ.get("MOCK_PORT", "8000"))
LATENCY_MS = int(os.environ.get("MOCK_LATENCY_MS", "300"))
FAILURE_PERCENT = int(os.environ.get("MOCK_FAILURE_PERCENT", "0"))
RATE_LIMIT_RPS = int(os.environ.get("MOCK_RATE_LIMIT_RPS", "0"))
AUTH_HEADER = os.environ.get("MOCK_AUTH_HEADER", "")
ANSWER = "This is a mock answer from Covise. Switch the block to real mode to call the actual API."


class TokenBucket:
    """Allows RATE_LIMIT_RPS requests per second on average, like a provider's quota."""

    def __init__(self, rate: int) -> None:
        self.rate = rate
        self.tokens = float(rate)
        self.updated = time.monotonic()
        self.lock = threading.Lock()

    def take(self) -> bool:
        if self.rate <= 0:
            return True
        with self.lock:
            now = time.monotonic()
            self.tokens = min(float(self.rate), self.tokens + (now - self.updated) * self.rate)
            self.updated = now
            if self.tokens >= 1:
                self.tokens -= 1
                return True
            return False


bucket = TokenBucket(RATE_LIMIT_RPS)


def log(**fields: Any) -> None:
    print(json.dumps({"logger": "mock", **fields}), flush=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        """Replaced by one JSON line per request (see handle_any)."""

    def do_GET(self) -> None:
        self.handle_any()

    def do_POST(self) -> None:
        self.handle_any()

    def do_PUT(self) -> None:
        self.handle_any()

    def do_PATCH(self) -> None:
        self.handle_any()

    def do_DELETE(self) -> None:
        self.handle_any()

    def handle_any(self) -> None:
        started = time.monotonic()
        status = self.respond()
        if self.path != "/healthz":
            log(
                event="mock request",
                level="info" if status < 400 else "warning",
                method=self.command,
                path=self.path,
                status=status,
                duration_ms=round((time.monotonic() - started) * 1000, 1),
            )

    def respond(self) -> int:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if self.path == "/healthz":
            return self.send_json(200, {"status": "ok"})
        if AUTH_HEADER and not self.headers.get(AUTH_HEADER):
            return self.send_json(401, {"error": f"missing {AUTH_HEADER} header"})
        if not bucket.take():
            return self.send_json(429, {"error": "rate limit exceeded"}, {"Retry-After": "1"})
        time.sleep(LATENCY_MS * random.uniform(0.5, 1.5) / 1000)
        if random.randrange(100) < FAILURE_PERCENT:
            return self.send_json(503, {"error": "mock failure"})
        try:
            body = json.loads(raw) if raw else None
        except ValueError:
            body = None
        if self.path.rstrip("/").endswith("/chat/completions") and isinstance(body, dict):
            return self.chat(body)
        return self.send_json(200, {"mock": NAME, "method": self.command, "path": self.path, "received": body})

    def chat(self, body: dict[str, Any]) -> int:
        model = str(body.get("model", "mock"))
        created = int(time.time())
        tokens = len(ANSWER.split())
        if not body.get("stream"):
            return self.send_json(
                200,
                {
                    "id": f"chatcmpl-mock-{created}",
                    "object": "chat.completion",
                    "created": created,
                    "model": model,
                    "choices": [
                        {"index": 0, "message": {"role": "assistant", "content": ANSWER}, "finish_reason": "stop"}
                    ],
                    "usage": {"prompt_tokens": 0, "completion_tokens": tokens, "total_tokens": tokens},
                },
            )
        # Server-sent events, one token at a time, the way streaming AI APIs answer.
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        for word in ANSWER.split(" "):
            delta = {"index": 0, "delta": {"content": word + " "}}
            chunk = {"object": "chat.completion.chunk", "model": model, "choices": [delta]}
            self.wfile.write(f"data: {json.dumps(chunk)}\\n\\n".encode())
            self.wfile.flush()
            time.sleep(0.03)
        self.wfile.write(b"data: [DONE]\\n\\n")
        return 200

    def send_json(self, status: int, payload: Any, headers: dict[str, str] | None = None) -> int:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)
        return status


if __name__ == "__main__":
    log(event="mock listening", level="info", port=PORT, latency_ms=LATENCY_MS, failure_percent=FAILURE_PERCENT)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
`;
}
