"""Drive the actual privately installed TUI executable through a real Linux PTY."""
import fcntl
import json
import os
import pty
import re
import selectors
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path

import pyte

args = json.loads(sys.stdin.readline())
ansi = re.compile(rb"\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-_])")
profile = Path(args["profile"])
for name in ("home", "config", "cache", "data", "tmp"):
    (profile / name).mkdir(mode=0o700, parents=True, exist_ok=True)


def run(chat=None):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
    environment = {
        "PATH": "/usr/bin:/bin", "HOME": str(profile / "home"), "TMPDIR": str(profile / "tmp"),
        "XDG_CONFIG_HOME": str(profile / "config"), "XDG_CACHE_HOME": str(profile / "cache"), "XDG_DATA_HOME": str(profile / "data"),
        "TERM": "xterm-256color", "COLORTERM": "truecolor", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8",
        "NANOBOT_TUI_THEME": "dark", "NANOBOT_TUI_BOOTSTRAP_URL": args["url"] + "/webui/bootstrap", "NANOBOT_TUI_BOOTSTRAP_SECRET": "synthetic",
        "NANOBOT_TUI_API_URL": args["url"], "NANOBOT_TUI_WORKSPACE": args["workspace"], "NANOBOT_TUI_VERSION": args["version"],
        "NANOBOT_TUI_MODEL": "synthetic-model", "NANOBOT_TUI_ACCESS": "workspace access",
    }
    if chat:
        environment["NANOBOT_TUI_CHAT_ID"] = chat
    child = subprocess.Popen([args["executable"]], stdin=slave, stdout=slave, stderr=slave, cwd=args["installation"], env=environment, start_new_session=True)
    os.close(slave)
    selector = selectors.DefaultSelector()
    selector.register(master, selectors.EVENT_READ)
    output = bytearray()
    screen = pyte.Screen(140, 40)
    terminal = pyte.ByteStream(screen)

    def accept(chunk):
        output.extend(chunk)
        terminal.feed(chunk)

    def visible():
        return "\n".join(screen.display)

    def wait_for(text, timeout=25):
        deadline = time.monotonic() + timeout
        while text not in visible():
            if child.poll() is not None:
                raise AssertionError(f"TUI exited early ({child.returncode}): {visible()[-2000:]!r}")
            if time.monotonic() > deadline:
                raise AssertionError(f"TUI missing {text!r}: {visible()[-2000:]!r}")
            for _key, _events in selector.select(0.1):
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    chunk = b""
                if chunk:
                    accept(chunk)
            if len(output) > 8 * 1024 * 1024:
                raise AssertionError("TUI output exceeded fixture bound")

    try:
        wait_for("Ready")
        wait_for(args["version"])
        if not chat:
            if args.get("runtimeModelChange"):
                print(json.dumps({"stage5Phase": "runtime-model"}), flush=True)
                wait_for(json.loads(sys.stdin.readline())["preset"])
            os.write(master, b"synthetic installed TUI input\r")
        wait_for("synthetic installed TUI answer")
        os.write(master, b"\x04")
        deadline = time.monotonic() + 8
        while child.poll() is None and time.monotonic() < deadline:
            for _key, _events in selector.select(0.1):
                try:
                    accept(os.read(master, 65536))
                except OSError:
                    pass
        assert child.poll() == 0, f"TUI exit status {child.poll()}"
        text = ansi.sub(b"", bytes(output)).decode("utf-8", "replace")
        match = re.search(r"Resume with: nanobot agent --session websocket:([a-f0-9-]{36})", text)
        assert match, text[-2000:]
        return match.group(1)
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        selector.close()
        os.close(master)


chat_id = run()
if args.get("restart"):
    print(json.dumps({"stage5Phase": "restart", "chat_id": chat_id}), flush=True)
    args["url"] = json.loads(sys.stdin.readline())["url"]
assert run(chat_id) == chat_id
print(json.dumps({"chat_id": chat_id, "firstRendered": True, "runtimeModelRendered": bool(args.get("runtimeModelChange")), "resumedRendered": True, "exitCodes": [0, 0], "backendRestarted": bool(args.get("restart"))}))
