# 第三十课 · 独立交付 MyBot v0.2

把程序复制到一个空目录，再启动四个全新的 Python 进程，分别检查版本、Git 查询、历史恢复和会话隔离。最后比较查询前后的 Git 快照，形成一份可重复执行的交付验收。

## 准备独立目录

- 列出交付物｜docs/learning/labs/lesson30.py:14-21:18｜docs/learning/labs/mybot/git_tool.py:1-9:5｜先从导入关系找依赖。Git 工具使用第十七课的查询函数，后者依赖第十六课的数据约定。最小目录要保留 labs 包入口、这两个模块和整个 mybot 子包。用于驱动验收的课件与测试脚本可以留在外面。
- 隔离程序与数据｜docs/learning/labs/lesson30.py:36-44:38｜docs/learning/labs/lesson17.py:76-85:78｜一个临时目录保存 release 程序和同级数据库，另一个演示仓库提供固定提交。运行结束后两个目录自动清理。交付给自己的长期版本应另存代码和数据库，不能依赖这些临时路径。
- 清理启动环境｜docs/learning/labs/lesson30.py:24-30:25｜docs/learning/labs/mybot/cli.py:34-40:35｜子进程去掉继承的 PYTHON 和 MYBOT_ 前缀变量，再启用 UTF-8。这样 PYTHONPATH 不会指回开发目录，已有模型配置也不会影响验收。Git 仍需由系统 PATH 提供。

## 从新进程运行

- 启动模块｜docs/learning/labs/lesson30.py:27-33:28｜docs/learning/labs/mybot/__main__.py:1-4:4｜启动命令使用当前解释器、-S 和模块名。-S 跳过 site 的自动初始化，避免依赖安装在常规第三方目录里的包。每次启动受 30 秒超时限制，非零退出会把错误传给验收程序。
- 核对版本｜docs/learning/labs/lesson30.py:37-42:41｜docs/learning/labs/mybot/cli.py:19-23:21｜第一个子进程只运行 --version。比较复制后的程序输出和当前包的版本号，排查错目录与版本不一致。版本一致仍然需要后续行为验证。
- 核对事实｜docs/learning/labs/lesson30.py:43-49:47｜docs/learning/labs/mybot/offline.py:27-36:31｜第二个进程在 A 会话发起第一次查询。独立获取的 Git 快照给出分支和 HEAD，实验检查回复中包含分支与前八位提交标识，再核对三类改动各一项。哈希值取自当次仓库，避免依赖固定字符串。

## 验收与发布

- 恢复历史｜docs/learning/labs/lesson30.py:45-51:50｜docs/learning/labs/mybot/offline.py:15-20:19｜第三个进程复用数据库和 A 会话。history 只输出本轮之前的用户消息。结果应恰好等于第一次查询的问题，这能验证上一个 Python 进程结束后历史仍可读取。
- 隔离会话｜docs/learning/labs/lesson30.py:49-53:51｜docs/learning/labs/mybot/cli.py:50-56:54｜第四个进程只把会话名换为 B，仍查相同仓库与数据库。预期输出「暂无历史消息」。如果出现 A 的内容，先检查会话键是否包含名称，以及写入时是否使用了同一个键。
- 检查副作用｜docs/learning/labs/lesson30.py:49-53:52｜docs/learning/labs/lesson17.py:65-73:72｜验收最后再读一次 Git 快照，要求分支、HEAD、最近五条以内的提交和三类路径与运行前相同。这个检查覆盖助手可见的 Git 状态，不能证明所有文件字节都未改变，更不能替代生产环境的权限审计。

## 动手验证

在仓库根目录运行。若使用独立实验包，先进入包含 run.py 的目录，执行 python run.py 30。整个实验仅使用 Python 3.11 及以上版本的标准库和 Git 2.28 及以上版本。

```bash
python docs/learning/run.py 30
```

**预期结果**　看到「独立目录启动成功 mybot 0.2.0」、main 分支与短提交标识、三类文件改动各一项，最后显示「跨进程恢复成功，会话 A 与 B 独立，Git 快照未变」。

**变式**　在另一台机器或新的空目录中放入 labs/__init__.py、labs/lesson16.py、labs/lesson17.py 和完整的 labs/mybot/。从 labs 的父目录运行以下命令。用真实路径替换示例占位符，数据库选择空白的个人文件。第二次请求应恢复第一次的问题。

```bash
python -S -m labs.mybot --version
python -S -m labs.mybot --repo /path/to/repo --db /path/to/private/v02.db --session A "查询当前分支"
python -S -m labs.mybot --repo /path/to/repo --db /path/to/private/v02.db --session A history
```

**交付记录**　写下 MyBot 版本、源代码提交、Python 与 Git 版本、执行命令、实际结果、已知限制和回退位置。保留所复用代码的许可证及署名。当前验收覆盖离线单用户、单写入者、可信工作树环境。并发写入和真实远程模型需另行验证。

<details>
<summary>为什么只在项目目录执行一次查询还不足以验收？</summary>

当前进程可能缓存了导入模块或对话，开发环境也可能提供了未打包的依赖。新目录和独立进程能暴露漏复制的模块以及只存在内存中的历史。

</details>

<details>
<summary>把会话名 B 改成 A，第四次调用会看到什么？</summary>

第三次调用本身已经把 history 作为一条用户消息保存。第四次继续使用 A，会看到第一次的问题和紧随其后的 history，空历史断言应当失败。

</details>
