"""Run one practical lesson or check all ten, with no model credentials."""
import argparse
import importlib
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LESSONS = tuple(str(n) for n in range(11, 21))


def main() -> int:
    parser = argparse.ArgumentParser(description="运行 nanobot 实战课程")
    parser.add_argument("lesson", choices=(*LESSONS, "all"), help="课程编号或 all")
    choice = parser.parse_args().lesson
    if not __debug__:
        parser.error("请关闭 Python 的 -O 优化模式，实验需要执行断言。")
    if choice == "all":
        failures = []
        for number in LESSONS:
            print(f"\n── 第 {number} 课 ──", flush=True)
            command = [sys.executable, str(HERE / "run.py"), number]
            try:
                if subprocess.run(command, timeout=90).returncode:
                    failures.append(number)
            except subprocess.TimeoutExpired:
                print("运行超时", file=sys.stderr)
                failures.append(number)
        print(f"\n通过 {len(LESSONS)-len(failures)}/{len(LESSONS)}")
        if failures:
            print("未通过的课程", ", ".join(failures))
        return int(bool(failures))

    # Keep sibling imports working both in a checkout and in the exported lab pack.
    if (HERE.parents[1] / "nanobot" / "__init__.py").exists():
        sys.path.insert(0, str(HERE.parents[1]))
    importlib.import_module(f"labs.lesson{choice}").main()
    print(f"第 {choice} 课通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
