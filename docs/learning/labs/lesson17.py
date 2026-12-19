"""Read a trusted worktree. Only demo_repo writes to a temporary Git repository."""
import json
import os
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from .lesson16 import Commit, Snapshot, check_limit, validate


class NotRepositoryError(RuntimeError):
    """The input is not a worktree root."""


def _git(root: Path, *args: str, date: str | None = None) -> str:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(LC_ALL="C", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
               GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0")
    if date:
        env.update(GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
    result = subprocess.run(
        ["git", "-c", "core.fsmonitor=false", *args], cwd=root, env=env,
        capture_output=True, timeout=10, check=False,
    )
    if result.returncode:
        if b"Permission denied" in result.stderr:
            raise PermissionError("没有读取 Git 仓库的权限")
        if b"not a git repository" in result.stderr:
            raise NotRepositoryError("目录不是有效 Git 仓库")
        raise RuntimeError(f"git {args[0]} 失败，退出码 {result.returncode}")
    return result.stdout.decode("utf-8", errors="surrogateescape")


def query(root: Path, limit: int = 5) -> Snapshot:
    root = root.resolve(strict=True)
    check_limit(limit)
    try:
        (root / ".git").stat()
    except FileNotFoundError as exc:
        raise NotRepositoryError("请选择 Git 工作树根目录") from exc
    status = _git(root, "status", "--porcelain=v2", "--branch", "--no-renames",
                  "--untracked-files=all", "-z")
    data: Snapshot = {"branch": None, "head": None, "commits": [],
                      "staged": [], "unstaged": [], "untracked": []}
    for record in status.split("\0"):
        if record.startswith("# branch.oid "):
            oid = record.removeprefix("# branch.oid ")
            data["head"] = None if oid == "(initial)" else oid
        elif record.startswith("# branch.head "):
            branch = record.removeprefix("# branch.head ")
            data["branch"] = None if branch == "(detached)" else branch
        elif record.startswith("? "):
            data["untracked"].append(record[2:])
        elif record.startswith("1 "):
            fields = record.split(" ", 8)
            x, y = fields[1]
            if x != ".":
                data["staged"].append(fields[8])
            if y != ".":
                data["unstaged"].append(fields[8])
        elif record.startswith("u "):
            raise RuntimeError("仓库存在未合并路径，需单独处理冲突")
    if data["head"]:
        log = _git(root, "log", "-z", f"--max-count={limit}", "--format=%H%x00%cI%x00%s",
                   data["head"], "--")
        values = log.removesuffix("\0").split("\0")
        for i in range(0, len(values), 3):
            sha, time, subject = values[i:i+3]
            data["commits"].append(Commit(sha=sha, time=time, subject=subject))
    validate(data, limit)
    return data


@contextmanager
def demo_repo() -> Iterator[Path]:
    with TemporaryDirectory() as folder:
        root = Path(folder)
        _git(root, "init", "-b", "main")
        for day, name in enumerate(("notes.md", "tasks.md"), 1):
            (root / name).write_text("初稿\n", encoding="utf-8")
            _git(root, "add", "--", name)
            _git(root, "-c", "user.name=Student", "-c", "user.email=student@example.invalid",
                 "commit", "-m", f"添加 {name}", date=f"2026-01-0{day}T09:00:00+08:00")
        for name in ("notes.md", "tasks.md", "draft file.md"):
            (root / name).write_text("修改稿\n", encoding="utf-8")
        _git(root, "add", "--", "notes.md")
        yield root


def main() -> None:
    with demo_repo() as root:
        before = _git(root, "status", "--porcelain=v1", "-z")
        data = query(root)
        assert data["branch"] == "main" and len(data["commits"]) == 2
        assert data["staged"] == ["notes.md"]
        assert data["unstaged"] == ["tasks.md"]
        assert data["untracked"] == ["draft file.md"]
        assert query(root, limit=1)["commits"] == data["commits"][:1]
        assert before == _git(root, "status", "--porcelain=v1", "-z")
        print("查询前后文件状态一致，三类改动各一项")
        print(json.dumps(data, ensure_ascii=False, indent=2))
