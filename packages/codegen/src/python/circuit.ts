import { doc, type PythonContext } from "./shared.js";

/** Generated whenever the node makes HTTP calls, breaker on or not, so app/ code importing CircuitOpen never breaks. */
export function circuitPy(ctx: PythonContext): string {
  return `${doc(`Circuit breakers for ${ctx.node.id}'s HTTP connections (turn one on per connection on the diagram).

Without one, every request to a dead dependency waits for its timeout, and
those waiting requests pile up until this service is unusable too: one failure
becomes two. A breaker notices repeated failures and fails fast instead:

  closed     calls go through; consecutive failures are counted.
  open       after failure_threshold failures in a row: calls are refused at
             once with CircuitOpen (no network call) for open_seconds.
  half-open  then one trial call goes through. Success closes the circuit;
             failure opens it again for another open_seconds.

Failures are transport errors, timeouts, 5xx responses and 429. Each process
has its own breaker: there is no coordination between replicas.

CircuitOpen subclasses httpx.TransportError, so code that already handles
"unreachable" keeps working. Catch it first to answer 503 with Retry-After.`)}
import time

import httpx
from opentelemetry import trace
from opentelemetry.trace import SpanKind, Status, StatusCode

from gen.logging import get_logger

log = get_logger(__name__)
_tracer = trace.get_tracer("covise.circuit")


class CircuitOpen(httpx.TransportError):
    """Refused without calling: the circuit to this dependency is open."""

    def __init__(self, dependency: str, retry_after: float, request: httpx.Request) -> None:
        super().__init__(f"circuit to {dependency} is open, retry in {retry_after:.1f}s", request=request)
        self.dependency = dependency
        self.retry_after = retry_after


class CircuitBreakerTransport(httpx.AsyncBaseTransport):
    """Wraps a transport. Your code keeps using the httpx client as usual."""

    def __init__(
        self,
        inner: httpx.AsyncBaseTransport,
        *,
        dependency: str,
        failure_threshold: int,
        open_seconds: float,
    ) -> None:
        self._inner = inner
        self.dependency = dependency
        self.failure_threshold = failure_threshold
        self.open_seconds = open_seconds
        self.state = "closed"
        self._failures = 0
        self._opened_at = 0.0
        self._trial_in_flight = False

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        trial = self._admit(request)
        try:
            response = await self._inner.handle_async_request(request)
        except httpx.TransportError:  # includes timeouts
            self._record(ok=False, trial=trial)
            raise
        except BaseException:  # cancelled (client went away): no verdict, but free the trial slot
            if trial:
                self._trial_in_flight = False
            raise
        self._record(ok=response.status_code < 500 and response.status_code != 429, trial=trial)
        return response

    def _admit(self, request: httpx.Request) -> bool:
        """Let the call through (returns True for the half-open trial) or raise CircuitOpen."""
        if self.state == "closed":
            return False
        remaining = self._opened_at + self.open_seconds - time.monotonic()
        if remaining <= 0 and not self._trial_in_flight:
            self.state = "half_open"
            self._trial_in_flight = True
            log.info("circuit half-open: sending a trial call", dependency=self.dependency)
            return True
        raise self._refuse(request, max(remaining, 1.0))

    def _refuse(self, request: httpx.Request, retry_after: float) -> CircuitOpen:
        # A short client span so the live view shows the refused call on this connection.
        with _tracer.start_as_current_span(
            f"{request.method} (circuit open)",
            kind=SpanKind.CLIENT,
            attributes={
                "http.request.method": request.method,
                "server.address": request.url.host,
                "covise.peer": self.dependency,
                "covise.circuit": "open",
                "error.type": "circuit_open",
            },
            record_exception=False,
            set_status_on_exception=False,
        ) as span:
            span.set_status(Status(StatusCode.ERROR, "circuit open"))
        return CircuitOpen(self.dependency, retry_after, request)

    def _record(self, *, ok: bool, trial: bool) -> None:
        if trial:
            self._trial_in_flight = False
        if ok:
            if self.state != "closed":
                log.info("circuit closed: calls resume", dependency=self.dependency)
            self.state = "closed"
            self._failures = 0
            return
        self._failures += 1
        if self.state == "half_open" or (self.state == "closed" and self._failures >= self.failure_threshold):
            self.state = "open"
            self._opened_at = time.monotonic()
            log.warning(
                "circuit opened: refusing calls",
                dependency=self.dependency,
                failures=self._failures,
                open_seconds=self.open_seconds,
            )

    async def aclose(self) -> None:
        await self._inner.aclose()

    async def __aenter__(self) -> "CircuitBreakerTransport":
        await self._inner.__aenter__()
        return self

    async def __aexit__(self, *args: object) -> None:
        await self._inner.__aexit__(*args)

`;
}
