"""Unprivileged loopback SSH with synthetic NSS, keys, home and process mounts."""

from __future__ import annotations

import os
import signal
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def local_ssh_fixture():
    with tempfile.TemporaryDirectory(prefix="nb-ssh-fixture-") as directory:
        root = Path(directory)
        process = None
        try:
            for name in ("host", "identity"):
                subprocess.run(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(root / name)], check=True)
            (root / "authorized_keys").write_text((root / "identity.pub").read_text())
            (root / "passwd").write_text(f"synthetic:x:{os.getuid()}:{os.getgid()}:Synthetic fixture:{root}:/bin/sh\n")
            (root / "group").write_text(f"synthetic:x:{os.getgid()}:\n")
            (root / "shadow").write_text("synthetic:x:20000:0:99999:7:::\n")
            (root / "nsswitch.conf").write_text("passwd: files\ngroup: files\nshadow: files\nhosts: files\n")
            (root / "hosts").write_text("127.0.0.1 localhost\n")
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            (root / "sshd_config").write_text(f"Port {port}\nListenAddress 127.0.0.1\nHostKey {root}/host\nAuthorizedKeysFile {root}/authorized_keys\nPidFile {root}/pid\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\nUseDNS no\nAllowUsers synthetic\n")
            args = ["/usr/bin/bwrap", "--die-with-parent", "--unshare-pid", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
            for path in ("/usr", "/bin", "/lib", "/lib64"):
                if Path(path).exists():
                    args.extend(["--ro-bind", path, path])
            args.extend(["--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache", "--bind", str(root), str(root)])
            for name in ("passwd", "group", "shadow", "nsswitch.conf", "hosts"):
                args.extend(["--ro-bind", str(root / name), "/etc/" + name])
            args.extend(["--chdir", str(root), "--cap-drop", "ALL", "/usr/sbin/sshd", "-D", "-e", "-f", str(root / "sshd_config")])
            with (root / "diagnostics").open("w") as log:
                process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True, env={"PATH": "/usr/bin:/bin", "HOME": str(root)})
                deadline = time.monotonic() + 5
                while True:
                    if process.poll() is not None:
                        raise RuntimeError((root / "diagnostics").read_text())
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                            break
                    except OSError:
                        if time.monotonic() > deadline:
                            raise
                        time.sleep(0.03)
                yield root, port
        finally:
            if process is not None:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=5)
