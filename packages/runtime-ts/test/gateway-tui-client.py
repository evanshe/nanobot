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


reference_name = None


def run(chat=None, reference=None, replay_reference=False):
    global reference_name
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
                raise AssertionError(f"TUI missing {text!r}: {[row.rstrip() for row in screen.display if row.strip()]!r}")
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
            if args.get("messageCapabilities"):
                command = b"!printf SYNTHETIC_NEVER_EXECUTE"
                os.write(master, command + b"\r")
                wait_for("Shell commands are unavailable on this gateway.")
                wait_for(command.decode())
                os.write(master, b"\x7f" * len(command))
            if args.get("helpSelection"):
                os.write(master, b"/n")
                wait_for("actual new menu", predicate=lambda: any("│ › /new" in row and "Reset this topic and start a new one." in row for row in screen.display))
                os.write(master, b"\t")
                wait_for("completed new input", predicate=lambda: any(row.strip() == "│ /new" for row in screen.display))
                os.write(master, b"\r")
                wait_for("New session started.")
                os.write(master, b"/c")
                wait_for("actual compact menu", predicate=lambda: any("│ › /compact" in row for row in screen.display))
                os.write(master, b"\t")
                wait_for("completed compact input", predicate=lambda: any(row.strip() == "│ /compact" for row in screen.display))
                os.write(master, b"\r")
                wait_for("Nothing to compact.")
                os.write(master, b"/h")
                wait_for("Show available slash commands.")
                os.write(master, b"\t")
                wait_for("completed help input", predicate=lambda: any(row.strip() == "│ /help" for row in screen.display))
                os.write(master, b"\r")
                wait_for("nanobot commands:")
                wait_for("/model [preset]")
                os.write(master, b"/sta")
                wait_for("actual status menu", predicate=lambda: any("│ › /status" in row and "Check runtime, provider, and channel status." in row for row in screen.display))
                os.write(master, b"\t")
                wait_for("completed status input", predicate=lambda: any(row.strip() == "│ /status" for row in screen.display))
                os.write(master, b"\r")
                wait_for("Usage tracking: not available for this provider")
                wait_for("Tasks: 0 active")
            if args.get("localAttachmentPath"):
                os.write(master, b"\x1b[200~" + args["localAttachmentPath"].encode() + b"\x1b[201~")
                wait_for("Attached synthetic-installed-local.md. Review before sending.")
                os.write(master, b"\x03")
                wait_for("cleared local attachment", predicate=lambda: "synthetic-installed-local.md" not in visible())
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
            if reference:
                os.write(master, b"@")
                wait_for("session reference palette", predicate=lambda: any("synthetic installed TUI input" in row and "session" in row and re.search(r"@[a-z]{4,16}", row) for row in screen.display))
                row = next(row for row in screen.display if "synthetic installed TUI input" in row and "session" in row and re.search(r"@[a-z]{4,16}", row))
                reference_name = re.search(r"@([a-z]{4,16})", row).group(1)
                os.write(master, b"\t")
                wait_for("chosen session reference", predicate=lambda: f"@{reference_name}" in visible() and not any("synthetic installed TUI input" in row and "session" in row for row in screen.display))
                os.write(master, b"synthetic installed TUI reference input\r")
            else:
                os.write(master, b"synthetic installed TUI input\r")
        wait_for("synthetic installed TUI reference answer" if reference or replay_reference else "synthetic installed TUI answer")
        if args.get("fileActivity"):
            os.write(master, b"/diff\r")
            wait_for("Last turn changes")
            wait_for(args["fileActivity"])
            wait_for("+1 -1")
            wait_for(args["fileBefore"])
            wait_for(args["fileAfter"])
            os.write(master, b"\x1b")
            wait_for("closed diff", predicate=lambda: "Last turn changes" not in visible())
        if chat and args.get("helpSelection"):
            wait_for("New session started.")
            wait_for("Nothing to compact.")
            wait_for("Usage tracking: not available for this provider")
            wait_for("Tasks: 0 active")
        if reference or replay_reference:
            wait_for(f"@{reference_name}")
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


source_chat_id = run()
chat_id = run(reference=source_chat_id) if args.get("sessionReferenceSelection") else source_chat_id
if args.get("restart"):
    print(json.dumps({"stage5Phase": "restart", "chat_id": chat_id}), flush=True)
    args["url"] = json.loads(sys.stdin.readline())["url"]
assert run(chat_id, replay_reference=bool(args.get("sessionReferenceSelection"))) == chat_id
print(json.dumps({"chat_id": chat_id, "deferredShellRefused": bool(args.get("messageCapabilities")), "localAttachmentRecognized": bool(args.get("localAttachmentPath")), "firstRendered": True, "newRendered": bool(args.get("helpSelection")), "helpRendered": bool(args.get("helpSelection")), "statusRendered": bool(args.get("helpSelection")), "runtimeModelRendered": bool(args.get("runtimeModelChange")), "runtimeModelMenuRendered": bool(args.get("runtimeModelChange")), "sessionModelRendered": bool(args.get("sessionModelSelection")), "resumedRendered": True, "exitCodes": [0, 0, 0] if args.get("sessionReferenceSelection") else [0, 0], "sessionReferenceRendered": bool(args.get("sessionReferenceSelection")), "reference_source_chat_id": source_chat_id if args.get("sessionReferenceSelection") else None, "reference_name": reference_name, "backendRestarted": bool(args.get("restart")), **({"fileActivityRendered": True} if args.get("fileActivity") else {})}))
