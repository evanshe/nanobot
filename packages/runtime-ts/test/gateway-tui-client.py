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

    def wait_for(text, timeout=25, predicate=None):
        deadline = time.monotonic() + timeout
        while not (predicate() if predicate is not None else text in visible()):
            if child.poll() is not None:
                raise AssertionError(f"TUI exited early ({child.returncode}): {[row.rstrip() for row in screen.display if row.strip()]!r}")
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

    def click_row(text, detail=None):
        def matches():
            return any(text in row and (detail is None or detail in row) for row in screen.display)

        wait_for(text, predicate=matches)
        for row, value in enumerate(screen.display):
            if text in value and (detail is None or detail in value):
                x, y = value.index(text) + max(1, len(text) // 2) + 1, row + 1
                os.write(master, f"\x1b[<0;{x};{y}M\x1b[<0;{x};{y}m".encode())
                return
        raise AssertionError(f"missing clickable row {text!r}")

    def select_model(current, selected):
        click_row(current + " ▾")
        click_row(selected)
        wait_for(selected + " ▾")

    try:
        wait_for("Ready")
        wait_for(args["version"])
        if not chat:
            if args.get("runtimeModelChange"):
                print(json.dumps({"stage5Phase": "runtime-model"}), flush=True)
                wait_for(json.loads(sys.stdin.readline())["preset"])
                click_row("Installed primary ▾")
                wait_for("current renamed catalog", predicate=lambda: any("Installed primary" in row and "synthetic-model" in row for row in screen.display))
                assert not any(re.search(r"synthetic-model\s+synthetic-model", row) for row in screen.display), "deleted preset stayed in the model picker"
                click_row("Installed primary", "synthetic-model")
                wait_for("closed model picker", predicate=lambda: not any("Installed backup" in row for row in screen.display))
            if args.get("sessionModelSelection"):
                select_model("Installed primary", "Installed backup")
                select_model("Installed backup", "Installed primary")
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
print(json.dumps({"chat_id": chat_id, "firstRendered": True, "runtimeModelRendered": bool(args.get("runtimeModelChange")), "runtimeModelMenuRendered": bool(args.get("runtimeModelChange")), "sessionModelRendered": bool(args.get("sessionModelSelection")), "resumedRendered": True, "exitCodes": [0, 0], "backendRestarted": bool(args.get("restart"))}))
