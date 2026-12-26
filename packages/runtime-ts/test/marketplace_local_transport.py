"""Only the I/O seam changes: original marketplace URLs and domain owners remain intact."""
from urllib.parse import quote

import httpx


class LocalMarketplaceTransport(httpx.AsyncBaseTransport):
    def __init__(self, origin):
        self.origin = origin
        self.transport = httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request):
        mapped = self.origin + "/marketplace/" + quote(str(request.url), safe="")
        copied = httpx.Request(request.method, mapped, headers={k: v for k, v in request.headers.items() if k.lower() != "host"})
        return await self.transport.handle_async_request(copied)

    async def aclose(self):
        await self.transport.aclose()
