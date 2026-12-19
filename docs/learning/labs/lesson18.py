"""用离线模型替身生成结构化日报草稿，逐条验证后再展示。"""

import json
from datetime import date, datetime
from zoneinfo import ZoneInfo

from .lesson17 import demo_repo, query


def select_day(commits: list[dict], day: str, zone: str) -> list[dict]:
    target = date.fromisoformat(day)
    timezone = ZoneInfo(zone)
    selected = []
    for entry in commits:
        instant = datetime.fromisoformat(entry["time"])
        if instant.tzinfo is None:
            raise ValueError("提交时间缺少时区")
        if instant.astimezone(timezone).date() == target:
            selected.append({"sha": entry["sha"], "subject": entry["subject"]})
    return selected


def offline_model(payload: str) -> list[dict]:
    """模拟一次结构化输出。只摘录标题，不推测测试或发布结果。"""
    rows = json.loads(payload)
    return [{"evidence": row["sha"], "summary": row["subject"]} for row in rows]


def verify(rows: list[dict], draft: list[dict]) -> None:
    expected = [{"evidence": row["sha"], "summary": row["subject"]} for row in rows]
    if draft != expected:
        raise ValueError("日报与提交证据不符")


def quote(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def report(snapshot: dict, day: str = "2026-01-02", zone: str = "Asia/Shanghai") -> str:
    rows = select_day(snapshot["commits"], day, zone)
    draft = offline_model(json.dumps(rows, ensure_ascii=False))
    verify(rows, draft)

    head = snapshot["head"]
    branch = snapshot["branch"] or (f"分离 HEAD {head[:8]}" if head else "待确认")
    lines = [f"开发日报 · {day} · {zone}", f"分支 {quote(branch)}", "已提交（本次查询范围内）"]
    if not draft:
        lines.append("无提交")
    for item in draft:
        lines.append(f"- {item['evidence'][:8]} {quote(item['summary'])}")

    lines.append("未提交（查询时的工作区快照）")
    for key, label in (("staged", "已暂存"), ("unstaged", "未暂存"), ("untracked", "未跟踪")):
        names = "、".join(quote(path) for path in snapshot[key])
        lines.append(f"- {label} {names or '无'}")
    lines.append("待确认 · 测试与发布结果未提供")
    return "\n".join(lines)


def main() -> None:
    with demo_repo() as root:
        snapshot = query(root)
        newest, earlier = snapshot["commits"]
        text = report(snapshot)
        assert newest["sha"][:8] in text and earlier["sha"][:8] not in text
        assert all(quote(path) in text for key in ("staged", "unstaged", "untracked") for path in snapshot[key])
        print("离线模拟模型 · 仅使用快照中的证据")
        print(text)

        west = report(snapshot, "2026-01-01", "America/Los_Angeles")
        assert newest["sha"][:8] in west and earlier["sha"][:8] not in west
        assert "无提交" in report(snapshot, "2026-01-03")
        print("跨日与无提交场景通过")

        rows = select_day(snapshot["commits"], "2026-01-02", "Asia/Shanghai")
        altered = offline_model(json.dumps(rows))
        altered[0]["summary"] += "，已发布"
        try:
            verify(rows, altered)
        except ValueError as exc:
            print("已拒绝未经证实的结论", exc)
        else:
            raise AssertionError("篡改的摘要未被识别")
