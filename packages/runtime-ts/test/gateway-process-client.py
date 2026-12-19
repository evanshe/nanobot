"""Independent Python black-box driver using only isolated loopback credentials."""
import asyncio
import json
import sys
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

import websockets

args = json.load(sys.stdin)


def get(path, token):
    with urlopen(Request(args["url"] + path, headers={"Authorization": "Bearer " + token}), timeout=5) as response:
        return json.load(response)


async def event(ws, kind):
    while True:
        value = json.loads(await asyncio.wait_for(ws.recv(), 5))
        if value["event"] == "error":
            raise AssertionError(value)
        if value["event"] == kind:
            return value


async def open_client(identity):
    token = get("/auth/token", args["secret"])["token"]
    ws = await websockets.connect(args["url"].replace("http:", "ws:") + "/ws?" + urlencode({"token": token, "terminal_protocol": "1", "terminal_instance": identity["gatewayId"]}))
    ready = await event(ws, "ready")
    return ws, ready


async def main():
    bootstrap = get("/webui/bootstrap", args["secret"])
    a, ready = await open_client(bootstrap["terminal"])
    try:
        assert ready["terminal"] == bootstrap["terminal"]
        assert ready["terminal"]["protocolVersion"] == 1
        capabilities = ready["terminal"]["webui"]["capabilities"]
        if args.get("expect_core"):
            assert "webui.core.v1" in capabilities
        else:
            assert capabilities == []
        if args["action"] == "history":
            chat = args["chat_id"]
            await a.send(json.dumps({"type": "attach", "chat_id": chat}))
            await event(a, "attached")
            turns = []
        else:
            await a.send(json.dumps({"type": "new_chat", "request_id": "process:create"}))
            attached = await event(a, "attached")
            assert attached["request_id"] == "process:create"
            chat = attached["chat_id"]
            b, _ = await open_client(bootstrap["terminal"])
            try:
                await b.send(json.dumps({"type": "attach", "chat_id": chat}))
                await event(b, "attached")
                await a.send(json.dumps({"type": "message", "chat_id": chat, "turn_id": "process:1", "content": "synthetic Python process input", "webui": True}))

                async def turn(ws):
                    frames = []
                    while True:
                        value = json.loads(await asyncio.wait_for(ws.recv(), 5))
                        assert value["event"] != "error", value
                        frames.append(value)
                        if value["event"] == "turn_end":
                            return frames
                turns = await asyncio.gather(turn(a), turn(b))
            finally:
                await b.close()
            await a.send(json.dumps({"type": "message", "chat_id": chat, "turn_id": "process:stop", "content": "/stop", "webui": True, "locale": "en"}))
            stopped = await event(a, "message_accepted")
            assert stopped["turn_id"] == "process:stop" and stopped["starts_turn"] is False
        history = get("/api/sessions/" + quote("websocket:" + chat, safe="") + "/webui-thread", bootstrap["api_token"])
        print(json.dumps({"chat_id": chat, "turns": turns, "history": history, "identity": bootstrap["terminal"], "api_token": bootstrap["api_token"]}))
    finally:
        await a.close()


asyncio.run(main())
