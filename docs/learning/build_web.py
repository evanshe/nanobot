"""Build the offline course from the pinned implementation and its tests."""
import base64
import io
import json
import re
import subprocess
from pathlib import Path
from textwrap import dedent
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from markdown_it import MarkdownIt

BASE = Path(__file__).resolve().parent
REV = "37c2af8ffc86c5adf0a9e42732e26722d8a4260b"
URL = f"https://github.com/HKUDS/nanobot/blob/{REV}/"
RUN = "nanobot/agent/runner.py"
TEST = "tests/agent/test_runner_core.py"
files = {
    path: subprocess.check_output(["git", "show", f"{REV}:{path}"], cwd=BASE, text=True).splitlines()
    for path in (RUN, TEST)
}


def snippet(path, start, end, focus):
    lines = files[path][start - 1:end]
    if not (1 <= start <= focus <= end <= len(files[path]) and files[path][focus-1].strip()):
        raise ValueError(f"Invalid source focus {path}:{start}-{end}:{focus}")
    return dict(path=path, start=start, end=end, focus=focus, code=dedent("\n".join(lines)))


def frame(text, run, test):
    return dict(text=text, sources=[snippet(RUN, *run), snippet(TEST, *test)])


def scenario(i):
    first = [(226, 231, 231), (617, 627, 624), (579, 583, 582)][i]
    result = [(256, 260, 257), (659, 662, 662), (604, 606, 606)][i]
    steps = [
        frame("这里走 initial_messages 分支。运行器把初始消息复制到本轮列表，后面追加工具结果时会用到它。此时还没有请求模型。",
              (391, 398, 393), [(245, 254, 246), (642, 650, 644), (588, 595, 590)][i]),
        frame("await 等待模型适配器返回。切到测试用例，查看模拟模型怎样提出 list_dir 请求。此时只拿到了调用参数，目录工具尚未执行。",
              (1001, 1006, 1005), first),
        frame("工具完成后，按调用 ID 从结果表中取值。tool_call_id 把这条工具消息和原请求配对，即使多个请求使用相同的工具名也能区分。",
              (593, 600, 597), [(239, 242, 242), (636, 640, 640), (584, 586, 586)][i]),
        frame(["回调已将工具结果追加到消息列表。continue 进入下一轮，测试把第二次请求保存到 captured_second_call，随后返回 done。",
               "回调完成后继续循环。模拟模型在前两次请求中都要求查询目录，第二次生成的调用 ID 是 call_2。",
               "循环再次请求模型。这个用例使用固定的模拟返回值，所以第二次仍收到 call_1。观察执行次数要看计数器。"][i],
              (652, 657, 657), [(236, 237, 236), first, first][i]),
    ]
    if not i:
        return steps + [frame("没有新的工具请求。运行器记录最终文本并退出循环。测试同时核对回复是 done，工具列表中只有一次 list_dir。",
                              (880, 885, 885), (256, 260, 256))]
    steps += [
        frame("第二轮的请求也交给工具执行器。on_settled 指定结果处理函数。这里每轮只有一个请求，因此第二轮结束时工具共执行两次。",
              (642, 653, 642), result),
        frame("普通轮次用完后，运行器传入 tools=None，仍然调用模型进行收尾。对照测试中的两个计数，第三次模型请求没有触发第三次工具执行。",
              (1405, 1413, 1408), result),
    ]
    if i == 1:
        steps.append(frame("模型返回非空总结，运行器采用这段文本。停止原因仍为 max_iterations，说明用户拿到了阶段性结论，任务仍可能有后续工作。",
                           (1391, 1394, 1394), (652, 657, 652)))
    else:
        steps.append(frame("模型在禁用工具后仍提出调用，1374 行的条件成立，1382 行返回空结果。普通超限路径在 913 行改用预设提示。测试确认工具仅执行两次。",
                           (1374, 1382, 1382), (597, 606, 606)))
        steps[-1]["sources"].append(snippet(RUN, 906, 913, 913))
    return steps


MYBOT = sorted((BASE / "labs/mybot").glob("*.py"))
LAB_FILES = [
    *MYBOT,
    BASE / "run.py", BASE / "labs/__init__.py", BASE / "labs/mcp_server.py",
    BASE / "labs/skills/daily/SKILL.md",
    *(BASE / f"labs/lesson{n}.py" for n in range(11, 31)),
]
LOCAL = {path.relative_to(BASE.parents[1]).as_posix(): path for path in LAB_FILES}


def mybot_app():
    """Build a directly executable Python zip application."""
    output = io.BytesIO()
    with ZipFile(output, "w") as archive:
        shared = [BASE / "labs" / name for name in ("__init__.py", "lesson16.py", "lesson17.py")]
        for path in [*shared, *MYBOT]:
            archive.writestr(ZipInfo(path.relative_to(BASE).as_posix()), path.read_bytes(), compress_type=ZIP_DEFLATED)
        archive.writestr(ZipInfo("__main__.py"), "from labs.mybot.cli import main\nraise SystemExit(main())\n")
    return output.getvalue()


def lab_pack():
    """Bundle only the explicit exercise sources and guides, with stable timestamps."""
    output = io.BytesIO()
    with ZipFile(output, "w") as archive:
        archive.writestr(ZipInfo("mybot.pyz"), mybot_app())
        guides = [next(BASE.glob(f"{n}-*.md")) for n in range(11, 31)]
        for path in [BASE / "LOCAL.md", *LAB_FILES, *guides]:
            name = "README.md" if path.name == "LOCAL.md" else path.relative_to(BASE.parents[1]).as_posix()
            archive.writestr(ZipInfo(name), path.read_text(encoding="utf-8"), compress_type=ZIP_DEFLATED)
    return base64.b64encode(output.getvalue()).decode("ascii")


def read_reference(ref):
    module, span, focus = ref.strip().split(":")
    path = module if "." in module else f"nanobot/{module}.py"
    if path in LOCAL:
        files[path] = LOCAL[path].read_text(encoding="utf-8").splitlines()
    elif path not in files:
        files[path] = subprocess.check_output(
            ["git", "show", f"{REV}:{path}"], cwd=BASE, text=True
        ).splitlines()
    start, end = map(int, span.split("-"))
    result = snippet(path, start, end, int(focus))
    if path in LOCAL:
        result["local"] = True
    return result


def read_course(md, number):
    lesson, = BASE.glob(f"{number:02}-*.md")
    body, practice = lesson.read_text(encoding="utf-8").split("## 动手验证", 1)
    intro, *sections = re.split(r"^## ", body, flags=re.M)
    heading, description = intro.split("\n", 1)
    groups = []
    for section in sections:
        title, *lines = section.strip().splitlines()
        items = []
        for line in filter(None, lines):
            name, main, related, text = line.removeprefix("- ").split("｜")
            sources = [read_reference(ref) for ref in (main, related)]
            items.append(dict(name=name, text=text, sources=sources))
        if not items:
            raise ValueError(f"{lesson}: empty section {title}")
        groups.append(dict(title=title, items=items))
    return dict(title=heading.split("·", 1)[-1].strip(),
                lead=md.renderInline(description.strip().split("\n")[0]),
                groups=groups, practice=md.render("## 动手验证" + practice))


def build():
    md = MarkdownIt().enable("table")
    plan = (BASE / "README.md").read_text(encoding="utf-8")
    weeks = []
    for section in plan.split("### ")[1:]:
        header, *tasks = section.strip().splitlines()
        days = []
        for task in tasks:
            if task.startswith("- [ ] "):
                title, body = task[6:].split("｜")
                days.append(dict(id=len(weeks)*5+len(days)+1, title=title, html=md.renderInline(body)))
        assert len(days) == 5
        weeks.append(dict(title=header[2:], phase=header[0], days=days))
    graph = (BASE / "map.md").read_text(encoding="utf-8").replace("SOURCE/", URL)
    rows = []
    for row in graph.splitlines():
        if row.startswith("| "):
            cells = [md.renderInline(c.strip()) for c in row.strip("|").split("|")]
            rows.append(dict(zip(("question", "first", "then", "verify"), cells, strict=True)))
    assert len(rows) == 9 and len(weeks) == 6
    lesson = (BASE / "01-tool-loop.md").read_text(encoding="utf-8").split("\n", 1)[1]
    return dict(courses={n: read_course(md, n) for n in range(2, 31)},
                pack=lab_pack(), setup=md.render((BASE / "LOCAL.md").read_text(encoding="utf-8")),
                weeks=weeks, map=rows[1:], sourceUrl=URL, mapHtml=md.render(graph),
                lessonHtml=md.render(lesson), planHtml=md.render(plan.split("### ")[0]),
                steps=[scenario(i) for i in range(3)])


if __name__ == "__main__":
    data = json.dumps(build(), ensure_ascii=False, indent=2)
    (BASE / "web/content.js").write_text(f"window.LEARN = {data};\n", encoding="utf-8")
