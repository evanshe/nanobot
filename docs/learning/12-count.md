# 第十二课 · 设计 Python 代码统计工具

先把「项目有多少 Python 代码」变成可复现的计数规则。将工作区根目录交给 count_python，返回文件数和物理行数。后续课程再把这个函数接入工具注册表。

## 定义统计口径

- 固定返回值｜docs/learning/labs/lesson12.py:13-17:13｜docs/learning/labs/lesson12.py:38-42:42｜调用方传入可信的项目根目录，返回两个整数 files 和 lines。只计算普通 .py 文件。注释、空行、末尾没有换行的最后一行都计入，空文件对行数的贡献为零。
- 准备样例｜docs/learning/labs/lesson12.py:45-52:50｜docs/learning/labs/lesson12.py:57-63:62｜先在空目录断言两个计数都为零，再写入样例。main.py 有注释、空行和一条没有结尾换行的语句，合计三行。子目录中的 util.py 另有两行。
- 列出排除项｜docs/learning/labs/lesson12.py:7-10:10｜docs/learning/labs/lesson12.py:51-56:55｜忽略 Git 元数据、虚拟环境和常见缓存目录。示例把 .py 文件故意放在三个排除目录中，其中一个位于 src 下，用来检查过滤是否也作用于嵌套目录。

## 限制读取范围

- 检查起点｜docs/learning/labs/lesson12.py:13-18:15｜docs/learning/labs/lesson12.py:21-26:24｜先拒绝作为根目录传入的符号链接，再严格解析路径。不存在的路径和普通文件会产生不同异常。调用方负责选定允许使用的工作区，不能让模型任意指定根目录。
- 建立范围｜docs/learning/labs/lesson12.py:18-24:22｜nanobot/execution/files.py:643-650:644｜启用 restrict_to_workspace，使用 WorkspaceFiles 取得受读取策略约束的搜索对象。search_tree 检查目标类型，对目录还会再次检查访问范围，防止单文件授权扩展为目录访问。
- 遍历目录｜docs/learning/labs/lesson12.py:26-36:30｜nanobot/execution/files.py:260-271:262｜把待扫描目录放入列表，每次取出一个，再加入符合条件的子目录。entries 会检查解析后的目录是否在根目录内。提前过滤缓存目录可以省掉整个子树的扫描。
- 跳过链接｜docs/learning/labs/lesson12.py:30-37:32｜nanobot/execution/files.py:271-280:272｜目录链接可能指回父目录，文件链接也可能指向重复内容。显式跳过两类链接，再检查后缀和普通文件类型。目录树应保持稳定，应用层检查无法提供进程级隔离。

## 读取与核对

- 授权打开｜docs/learning/labs/lesson12.py:36-41:38｜nanobot/execution/files.py:282-286:286｜每个候选文件都通过搜索对象读取。解析后若目标超出搜索树，仍会交给读取策略判断。打开文件失败时异常向上传递，调用方应报告失败，避免把读取失败解释成零行。
- 逐行计数｜docs/learning/labs/lesson12.py:37-42:40｜docs/learning/labs/lesson12.py:48-52:51｜用 Latin-1 逐字节映射，只识别换行，不解释源码文字。newline=None 统一处理 LF、CRLF 和 CR。按行迭代也能计入最后一个没有换行符的非空片段。
- 验收结果｜docs/learning/labs/lesson12.py:57-63:62｜docs/learning/labs/lesson12.py:27-36:35｜将实际结果与预先手算的两个文件、五个物理行比较。文件数偏大先查排除项和链接；文件数正确但行数偏小，先查空行和文件末尾。

## 动手验证

在仓库根目录的开发环境中运行。

```bash
python docs/learning/run.py 12
```

预期结果为「统计通过：2 个 Python 文件，共 5 个物理行。」实验运行在临时目录内，结束后会自动清理样例。

变式练习：在 fixtures 中增加一项 `"src/empty.py": b""`。先运行观察最后一个断言报告的实际值，再把预期改成 `{"files": 3, "lines": 5}` 复测。恢复原样，再往已有文件追加一个结尾换行符，观察为什么行数可以保持不变。

<details>
<summary>为什么只统计换行符数量会漏算 main.py 的一行？</summary>

main.py 的三行只有两个换行符。最后一行有内容但没有结尾换行，按行迭代仍会产出这个片段。

</details>

<details>
<summary>下一课把统计函数包装为工具时，要不要让模型传入项目根目录？</summary>

绑定当前已授权的项目根目录即可。模型只需请求统计，工具实现负责选择根目录，并将读取错误与成功计数分别返回。

</details>
