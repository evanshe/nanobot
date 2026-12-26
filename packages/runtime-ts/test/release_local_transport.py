"""Local HTTP transport seam; the real release feed still validates original URLs."""
from urllib.parse import quote, urlsplit

import httpx


class LocalReleaseTransport(httpx.AsyncBaseTransport):
    def __init__(self, origin: str):
        parsed = urlsplit(origin)
        if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password:
            raise ValueError("Release fixtures require an explicit localhost origin")
        self.origin = origin
        self.inner = httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request):
        url = self.origin + "/metadata/" + quote(str(request.url), safe="")
        return await self.inner.handle_async_request(httpx.Request(request.method, url, headers=request.headers, extensions=request.extensions))

    async def aclose(self):
        await self.inner.aclose()
