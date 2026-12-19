"""A JSON contract for a read-only Git assistant."""
import json
from datetime import datetime
from typing import TypedDict


class Commit(TypedDict):
    sha: str
    time: str
    subject: str


class Snapshot(TypedDict):
    branch: str | None
    head: str | None
    commits: list[Commit]
    staged: list[str]
    unstaged: list[str]
    untracked: list[str]


def check_limit(limit: int) -> None:
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("limit 必须是 1 到 100 之间的整数")


def validate(data: Snapshot, limit: int) -> None:
    check_limit(limit)
    commits = data["commits"]
    if len(commits) > limit:
        raise ValueError("提交条数超出约定")
    if data["head"] is None:
        if commits or not data["branch"]:
            raise ValueError("空仓库应有分支名且提交列表为空")
    elif not commits or commits[0]["sha"] != data["head"]:
        raise ValueError("首条提交必须对应 HEAD")
    for item in commits:
        if datetime.fromisoformat(item["time"]).utcoffset() is None:
            raise ValueError("提交时间必须包含时区")
    if set(data["untracked"]) & (set(data["staged"]) | set(data["unstaged"])):
        raise ValueError("未跟踪路径不能同时列为已跟踪")


def main() -> None:
    example: Snapshot = {
        "branch": "main", "head": None, "commits": [],
        "staged": [], "unstaged": [], "untracked": [],
    }
    validate(example, 1)
    sha = "a" * 40
    example["head"] = sha
    example["commits"] = [
        {"sha": sha, "time": "2026-01-02T09:00:00+08:00", "subject": "演示记录"},
    ]
    example["staged"] = ["notes.md"]
    example["unstaged"] = ["notes.md"]
    validate(example, 1)
    example["branch"] = None
    validate(example, 1)
    payload = json.dumps(example, ensure_ascii=False)
    assert json.loads(payload) == example
    print("空仓库、普通分支、分离 HEAD 均通过校验")
    print(payload)
    try:
        validate({**example, "head": "b" * 40}, 1)
    except ValueError as exc:
        print("已拦截错误样本：", exc)
    else:
        raise AssertionError("未发现 HEAD 不匹配")
