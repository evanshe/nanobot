# 第十四课 · 测试工具与工作区权限边界

复用第十三课的工具和真实注册表，在同一个临时目录连续测试空目录、正常计数、多余参数、访问受限和权限恢复。重点观察哪些请求能进入统计函数。

## 建立对照

- 隔离样例｜docs/learning/labs/lesson14.py:47-49:48｜nanobot/agent/tools/registry.py:36-43:37｜每次实验都创建一个全新的目录和独立注册表，重复运行时不会继承上一轮的测试文件。访问限制只作用于实验中的文件操作，程序无需修改真实项目或系统权限。
- 空目录成功｜docs/learning/labs/lesson14.py:15-20:18｜nanobot/agent/tools/registry.py:25-29:26｜先检查 is_tool_error_result，再检查文件数和行数都为零。空目录是一次成功的读取。如果把所有错误都转换成两个零，这个实验就无法辨别目录是否可读。
- 正常计数｜docs/learning/labs/lesson14.py:22-26:25｜nanobot/agent/tools/registry.py:197-205:205｜向原目录增加一行和两行的两个文件，再向同一个注册表发送相同请求。预期从零变成 2 个文件、3 行，用来检验后续限制解除时能否恢复相同结果。

## 验证参数拒绝

- 观察调用｜docs/learning/labs/lesson14.py:28-33:28｜nanobot/agent/tools/registry.py:197-205:201｜用 wraps 包装第十三课实际引用的计数函数。若发生调用，记录器会保留调用信息并转交原函数。这样就能区分执行前被阻止和执行中出错。
- 对比路径｜docs/learning/labs/lesson14.py:28-33:29｜nanobot/agent/tools/base.py:141-148:148｜分别尝试父目录和当前目录。工具的参数约定不接受 path，两个请求都应失败。当前目录也失败，说明此处拦截的是额外字段，与路径指向哪里无关。
- 证明未执行｜docs/learning/labs/lesson14.py:29-33:32｜nanobot/agent/tools/registry.py:151-157:152｜prepare_call 汇总参数错误。注册表收到错误后直接返回。除了断言两次响应都带错误状态，还要用 assert_not_called 核对统计函数一次也没运行。

## 验证读取限制

- 临时限制｜docs/learning/labs/lesson14.py:35-40:35｜nanobot/execution/files.py:38-46:42｜现在恢复合法的空参数，在 with 范围内排除整个工作区。exclude_file_paths 把路径临时加入当前上下文的排除列表。即使操作系统允许读取，nanobot 的文件接口也要执行这项限制。
- 进入文件层｜docs/learning/labs/lesson14.py:35-39:36｜nanobot/execution/files.py:53-56:55｜统计函数经 asyncio.to_thread 执行，当前上下文随调用传递。第十二课的 search_tree 在选择根目录时检查路径可见性，被排除的工作区会触发 WorkspaceBoundaryError。
- 核对错误码｜docs/learning/labs/lesson14.py:35-40:38｜nanobot/agent/tools/registry.py:205-211:209｜工作区拒绝访问会被统计工具捕获并转成 workspace_read。注册表添加错误提示时保留错误码。测试还检查返回文本不含临时根目录的绝对路径，避免向调用者暴露本机目录。
- 恢复访问｜docs/learning/labs/lesson14.py:42-44:43｜nanobot/execution/files.py:41-46:46｜离开 with 后，finally 使用令牌恢复之前的排除列表。用相同工具和相同参数再次读取，结果必须回到 2 个文件、3 行。这个对照也能发现限制意外残留的问题。

## 动手验证

在仓库根目录、已安装项目依赖的 Python 环境中运行。

```bash
python docs/learning/run.py 14
```

预期依次输出五条检查结果。空目录为零，正常目录为 2 个文件、3 行，额外参数被拒绝且计数函数未执行，工作区受限时返回错误，解除后计数恢复。所有测试都在临时目录运行，无需模型。

**变式**　把参数测试里的第二组输入改为合法的空字典，预测哪条断言会先失败。运行后恢复原值。这个练习仅验证应用层访问策略，操作系统级进程隔离需要单独验证。

<details>
<summary>两个路径参数都被拒绝，能据此证明工作区边界生效吗？</summary>

不能。两次请求都在参数检查时提前返回。只有后续的合法空参数请求到达文件层，才验证了排除工作区的限制。

</details>

<details>
<summary>为什么还要在解除限制后再查询一次？</summary>

如果工具始终拒绝读取，单独检查拒绝结果也可能通过。先成功、再拒绝、最后成功，才能检验限制在指定范围内生效且正确恢复。

</details>
