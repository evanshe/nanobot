"""Verify version, offline defaults and environment-based configuration."""

import io
import os
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from .lesson17 import demo_repo
from .mybot import __version__, cli


def main() -> None:
    output = io.StringIO()
    with redirect_stdout(output):
        try:
            cli.main(["--version"])
        except SystemExit as exc:
            assert exc.code == 0
    assert output.getvalue().strip() == f"mybot {__version__}"
    print("版本检查通过", output.getvalue().strip())

    with demo_repo() as root, TemporaryDirectory() as tmp:
        db = Path(tmp) / "state.db"
        args = ["--repo", str(root), "--db", str(db), "查看仓库"]
        fake = {"MYBOT_ENDPOINT": "https://example.invalid/v1/chat/completions",
                "MYBOT_MODEL": "sample", "MYBOT_API_KEY": "test-only"}
        with patch.dict(os.environ, fake), patch("socket.getaddrinfo", side_effect=AssertionError):
            result = cli.main(args)
        assert result == 0 and db.is_file()
        assert b"test-only" not in db.read_bytes()
        print("已配置远程变量，未指定 --remote，仍走离线查询")

        errors = io.StringIO()
        with patch.dict(os.environ, fake), redirect_stderr(errors):
            del os.environ["MYBOT_MODEL"]
            result = cli.main(["--remote", *args])
        assert result == 1 and "MYBOT_MODEL" in errors.getvalue()
        assert "test-only" not in errors.getvalue()
        print("缺少 MYBOT_MODEL，已在请求前停止")
