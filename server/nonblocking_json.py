"""Encode ordinary JSON responses on workers, keeping the ASGI loop responsive."""
from fastapi.routing import APIRoute, request_response
from fastapi.utils import is_body_allowed_for_status_code
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse


class NonBlockingJSONResponse(JSONResponse):
    def __init__(self, content, status_code: int = 200, *args, **kwargs):
        self._payload = content
        super().__init__(content, status_code, *args, **kwargs)

    def render(self, content):
        # FastAPI has already applied response-model validation. Encoding waits
        # until __call__, where synchronous JSON work can leave the event loop.
        return b''

    async def __call__(self, scope, receive, send):
        self.body = (await run_in_threadpool(JSONResponse.render, self, self._payload)
                     if is_body_allowed_for_status_code(self.status_code) else b'')
        del self._payload
        # Dependency-injected headers and cookies were merged after construction.
        self.raw_headers = [(k, v) for k, v in self.raw_headers if k != b'content-length']
        if is_body_allowed_for_status_code(self.status_code):
            self.raw_headers.append((b'content-length', str(len(self.body)).encode('ascii')))
        await super().__call__(scope, receive, send)


def install(app):
    count = 0
    seen = set()
    def visit(routes):
        nonlocal count
        for route in routes:
            if id(route) in seen:
                continue
            seen.add(id(route))
            included = getattr(route, 'original_router', None)
            if included is not None:
                visit(included.routes)
                # Newer FastAPI releases retain included routers lazily.
                for name in ('_effective_candidates_version', '_effective_low_priority_routes_version'):
                    if hasattr(route, name):setattr(route, name, None)
            if isinstance(route, APIRoute) and getattr(route.response_class, 'value', route.response_class) is JSONResponse:
                route.response_class = NonBlockingJSONResponse
                route.app = request_response(route.get_route_handler())
                count += 1
    visit(app.routes)
    app.state.nonblocking_json_routes = count
    return count
