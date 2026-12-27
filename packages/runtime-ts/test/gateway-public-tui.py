"""Actual installed terminal and public listener; no protocol emulator."""
import fcntl
import json
import os
import pty
import re
import selectors
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path

import pyte

args = json.loads(sys.stdin.readline())
root = Path(args["root"])
root.mkdir(mode=0o700)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
env = {"PATH": "/usr/bin:/bin", "HOME": str(root), "TMPDIR": str(root), "XDG_CONFIG_HOME": str(root), "XDG_CACHE_HOME": str(root), "XDG_DATA_HOME": str(root), "TERM": "xterm-256color", "LANG": "C.UTF-8", "COLORTERM": "truecolor", "NANOBOT_TUI_THEME": "dark", "NANOBOT_TUI_BOOTSTRAP_URL": args["url"] + "/webui/bootstrap", "NANOBOT_TUI_BOOTSTRAP_SECRET": args["secret"], "NANOBOT_TUI_API_URL": args["url"], "NANOBOT_TUI_VERSION": args["version"], "NANOBOT_TUI_CHAT_ID": args["chat"], "NANOBOT_TUI_WORKSPACE": args["workspace"], "NANOBOT_TUI_MODEL": "synthetic-model", "NANOBOT_TUI_ACCESS": "workspace access"}
child = subprocess.Popen([args["executable"]], stdin=slave, stdout=slave, stderr=slave, cwd=root, env=env, start_new_session=True)
os.close(slave)


def terminate(_number, _frame):
    child.terminate()
    raise SystemExit(1)


signal.signal(signal.SIGTERM, terminate)
selector = selectors.DefaultSelector()
selector.register(master, selectors.EVENT_READ)
screen = pyte.Screen(140, 40)
stream = pyte.ByteStream(screen)


def wait_for(text):
    deadline = time.monotonic() + 40
    while text not in "\n".join(screen.display):
        if child.poll() is not None or time.monotonic() > deadline:
            raise AssertionError(f"TUI missing {text}: {screen.display}")
        for _key, _events in selector.select(0.1):
            stream.feed(os.read(master, 65536))


try:
    if args.get("dream"):
        wait_for("Ready")
        os.write(master, b"/dream\r")
        wait_for("Dreaming...")
        print(json.dumps({"stage": "tui-ready"}), flush=True)
        wait_for("Dream completed")
    elif args.get("trigger"):
        wait_for("Ready")
        os.write(master, b"/trigger Installed local report\r")
        wait_for("Trigger created: Installed local report")
        wait_for("--pilot-profile")
        match = re.search(r"trg_[A-Z2-9]{8}", "\n".join(screen.display))
        assert match is not None, screen.display
        print(json.dumps({"stage": "tui-ready", "triggerId": match.group(0)}), flush=True)
    elif args.get("mention"):
        wait_for("Ready")
        name = args["mention"]
        os.write(master, ("@" + name[:-1]).encode())
        wait_for("@" + name)
        os.write(master, b"\t")
        os.write(master, b"run the fixture")
        wait_for("run the fixture")
        os.write(master, b"\r")
        wait_for(args["expected"])
        print(json.dumps({"stage": "tui-ready"}), flush=True)
    elif args.get("expected"):
        wait_for(args["expected"])
        print(json.dumps({"stage": "tui-ready"}), flush=True)
    else:
        wait_for("synthetic public shared ans")
        print(json.dumps({"stage": "tui-ready"}), flush=True)
        wait_for("synthetic public shared answer")
    wait_for("Ready")
    os.write(master, b"\x04")
    child.wait(timeout=10)
    assert child.returncode == 0
    print(json.dumps({"tui": True, "chat": args["chat"], "persistedPublicAnswer": True, "dream": bool(args.get("dream"))}), flush=True)
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    selector.close()
    os.close(master)
