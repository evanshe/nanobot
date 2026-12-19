"""Count physical lines under a trusted, caller-selected project root."""

from io import TextIOWrapper
from pathlib import Path
from tempfile import TemporaryDirectory

from nanobot.agent.skill_metadata import BUILTIN_SKILLS_DIR
from nanobot.execution.files import WorkspaceFiles

SKIP = {".git", ".venv", "venv", "__pycache__", ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache"}


def count_python(root: Path) -> dict[str, int]:
    """Count regular .py files, including blank lines and a final unterminated line."""
    if root.is_symlink():
        raise PermissionError("工作区根目录不能是符号链接")
    root = root.resolve(strict=True)
    workspace = WorkspaceFiles(
        workspace=root, restrict_to_workspace=True,
        builtin_skills=BUILTIN_SKILLS_DIR, plugin_skill_roots=lambda *_: (),
    )
    tree = workspace.search_tree(str(root))
    if not tree.is_directory:
        raise NotADirectoryError(root)

    pending = [tree.root]
    files = lines = 0
    while pending:
        directory = pending.pop()
        for entry in tree.entries(directory):
            path = directory / entry.name
            if entry.is_directory_link or path.is_symlink():
                continue
            if entry.is_directory:
                if entry.name not in SKIP:
                    pending.append(path)
            elif path.suffix == ".py" and path.is_file():
                with tree.read_file(path).open() as (stream, _):
                    with TextIOWrapper(stream, encoding="latin-1", newline=None) as source:
                        lines += sum(1 for _ in source)
                files += 1
    return {"files": files, "lines": lines}


def main() -> None:
    with TemporaryDirectory() as temp:
        root = Path(temp)
        assert count_python(root) == {"files": 0, "lines": 0}
        fixtures = {
            "main.py": b"# demo\n\nprint(1)",
            "src/util.py": b"def answer():\r\n    return 42\r\n",
            "notes.md": b"ignored",
            ".venv/package.py": b"ignored",
            ".git/hook.py": b"ignored",
            "src/__pycache__/copy.py": b"ignored",
        }
        for name, data in fixtures.items():
            file = root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
        result = count_python(root)
        assert result == {"files": 2, "lines": 5}, result
        print(f"统计通过：{result['files']} 个 Python 文件，共 {result['lines']} 个物理行。")
