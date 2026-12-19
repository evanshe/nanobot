"""Smoke-test a clean copy with no checkout, site packages or network service."""

import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from .lesson17 import demo_repo, query
from .mybot import __version__


def stage(destination: Path) -> None:
    source = Path(__file__).resolve().parent
    package = destination / "labs"
    package.mkdir(parents=True)
    for name in ("__init__.py", "lesson16.py", "lesson17.py"):
        shutil.copyfile(source / name, package / name)
    shutil.copytree(source / "mybot", package / "mybot",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))


def launch(folder: Path, *args: str) -> str:
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "MYBOT_"))}
    env["PYTHONUTF8"] = "1"
    result = subprocess.run(
        [sys.executable, "-S", "-m", "labs.mybot", *args],
        cwd=folder, env=env, capture_output=True, encoding="utf-8", timeout=30,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip())
    return result.stdout.strip()


def main() -> None:
    with TemporaryDirectory() as tmp, demo_repo() as repo:
        folder = Path(tmp) / "release"
        stage(folder)
        version = launch(folder, "--version")
        assert version == f"mybot {__version__}"
        print("独立目录启动成功", version)
        options = ["--repo", str(repo), "--db", str(Path(tmp) / "state.db")]
        before = query(repo)
        question = "第一次查询"
        answer = launch(folder, *options, "--session", "A", question)
        assert before["branch"] in answer and before["head"][:8] in answer
        assert "已暂存 1，未暂存 1，未跟踪 1" in answer
        print(answer)
        assert launch(folder, *options, "--session", "A", "history") == question
        assert launch(folder, *options, "--session", "B", "history") == "暂无历史消息"
        assert query(repo) == before
        print("跨进程恢复成功，会话 A 与 B 独立，Git 快照未变")
