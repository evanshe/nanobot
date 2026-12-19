# 第二十七课 · 故障模拟与恢复

工具已经执行，保存对话时却收到中断异常。该重新请求模型，还是只补写结果？用七个离线场景追踪调用次数与 SQLite 记录。实验在同一进程中模拟中断，假设每个会话同一时刻只有一个写入者。

## 留下可比较的记录

- 隔离七次实验｜docs/learning/labs/lesson27.py:81-85:84｜docs/learning/labs/lesson27.py:30-35:34｜每个场景使用一个新的临时数据库。在 A 中写入上一轮对话，另用 B 保存一条独立记录。后面重新打开数据库，对比 A 应该保留的内容，并检查 B 是否受到影响。
- 保存原始快照｜docs/learning/labs/mybot/recovery.py:8-13:10｜docs/learning/labs/mybot/loop.py:13-18:15｜run_saved 先读历史，再执行一轮。循环先深拷贝历史，然后追加新消息。这样 previous 始终保留旧内容，保存被中断时才能用它判断数据库是否仍处于原状态。
- 记录真实调用｜docs/learning/labs/lesson27.py:35-42:36｜docs/learning/labs/mybot/loop.py:43-47:45｜把模拟操作 record 注册成工具，使用 Mock 记录每次调用。工具抛出异常时，运行器还没执行 executions 加一。因此判断有没有重复尝试，要核对工具入口的调用次数。

## 识别不能自动重跑的情况

- 模型超时｜docs/learning/labs/lesson27.py:41-48:45｜docs/learning/labs/mybot/loop.py:20-26:21｜第一次请求让工具执行，第二次请求抛出 TimeoutError。模型未返回最终答案，历史仍停在上一轮。外部动作可能已经生效，真实系统应先核实动作结果，再决定能否重新发起请求。
- 工具失败｜docs/learning/labs/lesson27.py:36-39:38｜docs/learning/labs/lesson27.py:50-58:57｜tool 场景让工具首次调用就报告权限不足。错误原样传给调用方，测试检查类型。此时模型只被请求一次，工具尝试一次，没有保存。修复权限前反复请求也无法解决问题。
- 预算不足｜docs/learning/labs/mybot/loop.py:25-30:28｜docs/learning/labs/lesson27.py:43-48:47｜默认工具预算是两次。第一轮已用一次，第二轮又同时要求两次。循环在执行第二批之前检查总量，整批停止并返回 max_tools。run_saved 只提交 completed 结果，所以已有历史不被部分对话替换。

## 有限重试与验收

- 提交前中断｜docs/learning/labs/lesson27.py:18-24:21｜docs/learning/labs/mybot/recovery.py:15-24:23｜before 在第一次写入之前抛出 InterruptedError。重新读取发现数据仍与 previous 一致，可以把已经算好的完整消息再写一次。第二次保存位于异常处理分支内，若持续中断，异常直接传出，最多尝试两次。
- 确认丢失｜docs/learning/labs/lesson27.py:22-27:27｜docs/learning/labs/mybot/recovery.py:15-20:19｜after 先成功提交，再模拟确认丢失。收到的异常和上一步类型相同，但读回来的消息已经等于目标结果，因此直接返回。此时只需要一次写入，模型和工具都不再执行。
- 检测冲突｜docs/learning/labs/mybot/recovery.py:17-24:22｜docs/learning/labs/lesson27.py:18-25:23｜conflict 在中断前写入另一份记录。它既不等于原始快照，也不等于目标结果。实验拒绝覆盖并报告冲突。读回再比较无法消除检查与写入之间的并发竞争，多写入者需要数据库事务中的版本校验。
- 重开数据库｜docs/learning/labs/lesson27.py:64-73:68｜docs/learning/labs/lesson27.py:71-78:77｜七组都断言工具只被调用一次。再用独立的 Store 读取持久记录，确认成功场景只增加一组完整的用户、助手、工具、助手消息，冲突时保留其他记录，失败时恢复到上次已保存的历史。

## 动手验证

在仓库根目录运行。使用标准库模拟模型和工具，不连接外部服务，也无需真的终止进程。

```bash
python docs/learning/run.py 27
```

| 场景 | 工具调用 | 本轮保存尝试 | 重读会话 A 的结果 |
|---|---|---|---|
| timeout、tool、budget | 各 1 次 | 0 次 | 原历史 |
| before | 1 次 | 2 次 | 完整新对话，只追加一轮 |
| after | 1 次 | 1 次 | 完整新对话，只追加一轮 |
| persistent | 1 次 | 2 次 | 原历史，报告持续中断 |
| conflict | 1 次 | 1 次 | 保留其他写入并报告冲突 |

**验收**　末行应显示第 27 课通过。工具调用次数包括失败的尝试，保存次数不包含初始化数据库的操作。所有场景均需保持会话 B 不变。

**变式**　在实验副本中将 lesson27.py 第 20 行的首次中断条件从 attempts == 1 改成 attempts <= 2。预测 before 场景为何不能完成。运行后找到未满足的断言，再恢复原条件复测。

<details>
<summary>为什么保存重试时不能再次调用 run？</summary>

原模型请求和工具执行可能都已成功。重复整轮会再次触发外部动作。实验把 run 放在保存的异常处理范围之外，只复用已经得到的完整消息。

</details>

<details>
<summary>进程突然断电后，这段代码能保证外部操作只发生一次吗？</summary>

不能。进程退出后，内存中的目标消息可能丢失。上线时应让带副作用的工具接收持久的操作标识，记录执行状态，并允许查询或去重。无法确认结果时，应暂停并请用户核对。

</details>
