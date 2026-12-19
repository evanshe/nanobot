# 第 11～20 课本地实战

需要 Python 3.11 以上版本和 Git 2.28+。以下命令在项目或实战包解压后的根目录执行。示例只在临时目录中创建数据，运行结束后自动清理。第 15 课会启动本机 Python 子进程。第 18、20 课用确定性的离线逻辑模拟模型回答，工具调用和 Git 查询真实执行。所有用例均无需模型密钥。

## 准备环境

已有当前项目开发环境时，直接用该环境运行。只有实战包时，先创建虚拟环境并安装匹配的 nanobot，首次安装需要联网。

```bash
python -m venv .venv
source .venv/bin/activate
export NANOBOT_SKIP_WEBUI_BUILD=1
python -m pip install "nanobot-ai @ git+https://github.com/HKUDS/nanobot.git@37c2af8ffc86c5adf0a9e42732e26722d8a4260b"
```

Windows PowerShell 将第二行换成 `.\.venv\Scripts\Activate.ps1`，第三行换成 `$env:NANOBOT_SKIP_WEBUI_BUILD="1"`。若在完整 nanobot 源码仓库中，新建环境后使用 `python -m pip install -e ".[dev]"` 安装当前项目。安装命令与 Python 脚本应使用同一个解释器。

## 运行及调试

```bash
python docs/learning/run.py 11
python docs/learning/run.py 20
python docs/learning/run.py all
```

把编号换成 11～20 之间的任意整数即可独立运行。每课应显示「第 N 课通过」，全部运行时汇总为「通过 10/10」。遇到失败，先单独运行该编号并查看报错。调试时在 `docs/learning/labs/lessonNN.py` 中的 main 函数设置断点，以 `docs/learning/run.py` 为启动文件，参数为课号。请保留 Python 默认的断言检查。

每课 Markdown 末尾提供练习和预期结果。实战包包含这些讲义、运行入口、示例源码和技能文件。完整工作台中的「离线版」用于浏览课程，浏览器不会执行 Python。
