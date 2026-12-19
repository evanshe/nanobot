"""Load a workspace skill and inspect the exact instructions for this turn."""

from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory

from nanobot.agent.skills import SkillsLoader

SKILL = Path("skills/daily/SKILL.md")
REQUEST = "$daily 整理日报。分支 dev，已提交 abc1234 修复排版，未暂存 notes.md。"


def main() -> None:
    with TemporaryDirectory() as temp:
        workspace = Path(temp)
        target = workspace / SKILL
        target.parent.mkdir(parents=True)
        copyfile(Path(__file__).parent / SKILL, target)

        loader = SkillsLoader(workspace, builtin_skills_dir=workspace / "builtins")
        entry = next(item for item in loader.list_skills() if item["name"] == "daily")
        assert entry["source"] == "workspace"
        summary = loader.build_skills_summary()
        assert "根据用户提供的 Git 记录整理开发日报" in summary
        assert "# 开发日报" not in summary
        print("技能目录", summary, sep="\n")

        assert loader.get_explicitly_invoked_skills(REQUEST + " $daily") == ["daily"]
        block = loader.build_explicit_skill_runtime_context(REQUEST)
        assert block is not None and block.source == "explicit_skills"
        assert "description:" not in block.content
        assert all(label in block.content for label in ("已提交", "未提交", "待确认"))
        print("示例请求", REQUEST)
        print("本轮指令", block.content, sep="\n")

        ordinary = REQUEST.removeprefix("$daily ")
        assert loader.build_explicit_skill_runtime_context(ordinary) is None
        print("验证通过：重复引用只加载一次，移除引用后没有显式技能块。")
