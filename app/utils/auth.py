"""Optional shared-key protection for the whole API."""

import hmac

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

PUBLIC_PATHS = {"/", "/health"}


class ApiKeyMiddleware:
    """Reject requests without the right X-API-Key header.

    Written as plain ASGI middleware so streamed audio is passed through
    untouched.
    """

    def __init__(self, app: ASGIApp, api_key: str) -> None:
        self.app = app
        self.api_key = api_key.encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"] not in PUBLIC_PATHS:
            supplied = dict(scope["headers"]).get(b"x-api-key", b"")
            if not hmac.compare_digest(supplied, self.api_key):
                response = JSONResponse({"detail": "Invalid or missing API key"}, status_code=401)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)
