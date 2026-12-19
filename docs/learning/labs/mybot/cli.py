"""Run one Git assistant turn against a trusted local worktree."""

import argparse
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

from . import __version__
from .core import Provider, Registry
from .git_tool import git_tool
from .offline import OfflineProvider
from .recovery import run_saved
from .store import Store


def parse_args(argv=None):
    parser = argparse.ArgumentParser(prog="mybot", description="单次查询 Git，默认离线运行")
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument("--repo", type=Path, required=True, help="可信 Git 工作树根目录")
    parser.add_argument("--db", type=Path, required=True, help="会话数据库，建议放在仓库外")
    parser.add_argument("--session", default="default", help="会话名，默认 default")
    parser.add_argument("--remote", action="store_true",
                        help="允许向 MYBOT_ENDPOINT 发送提示、当前远程会话历史和工具结果")
    parser.add_argument("prompt", help="要发送的消息，离线模式可用 history 查看先前问题")
    args = parser.parse_args(argv)
    if not args.session.strip() or not args.prompt.strip():
        parser.error("请提供非空会话名和消息")
    return args


def configure(remote: bool) -> tuple[Provider, list[str]]:
    if not remote:
        return OfflineProvider(), ["offline"]
    keys = ("MYBOT_ENDPOINT", "MYBOT_MODEL", "MYBOT_API_KEY")
    missing = [key for key in keys if not os.environ.get(key, "").strip()]
    if missing:
        raise ValueError("缺少环境变量 " + ", ".join(missing))
    from .remote import RemoteProvider

    endpoint, model, secret = (os.environ[key] for key in keys)
    return RemoteProvider(endpoint, model, secret), ["remote", endpoint, model]


def main(argv=None) -> int:
    args = parse_args(argv)
    try:
        root = args.repo.resolve(strict=True)
        if not (root / ".git").exists():
            raise ValueError("请选择可信 Git 工作树根目录")
        provider, scope = configure(args.remote)
        key = json.dumps([str(root), scope, args.session])
        registry = Registry([git_tool(root)])
        result = run_saved(provider, registry, Store(args.db), key, args.prompt)
    except (OSError, RuntimeError, ValueError, sqlite3.Error, subprocess.SubprocessError) as exc:
        print(f"运行失败（{type(exc).__name__}）：{exc}", file=sys.stderr)
        return 1
    print(result.text)
    if result.reason != "completed":
        print(f"本轮未保存：{result.reason}", file=sys.stderr)
        return 1
    return 0
