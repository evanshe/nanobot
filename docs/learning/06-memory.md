# 第六课 · Session 会话与 Memory 长期记忆

假设你在会话 A 说「日报请用中文」，会话 B 怎样才能知道这项偏好？跟踪一次普通会话保存，再观察可选的归档与 Dream 整理流程，找出跨会话共享的条件。

## 找到会话

- 确认身份｜nanobot/agent/loop.py:1827-1834:1827｜nanobot/cli/agent.py:158-163:160｜处理消息时优先采用指定的会话键。单次 CLI 默认使用 cli:direct，因此重新执行命令仍可能延续上次对话。实验时用两个不同的会话键 A 和 B。
- 只读查询｜nanobot/session/state.py:423-431:427｜nanobot/session/state.py:433-440:439｜read 遇到不存在的会话会返回 None，读到已有会话则交出独立副本。只检查身份与元数据时，read_header 会省去消息历史。修改副本还需要显式提交才能持久化。
- 按需创建｜nanobot/session/state.py:480-483:483｜nanobot/session/state.py:464-473:471｜普通对话调用 get，先读取已有状态。缺失时切到写操作，再次核实会话是否存在，确实缺失才创建并提交。这样首次提问就有独立的会话记录。

## 保存一轮对话

- 获取草稿｜nanobot/session/state.py:450-458:454｜nanobot/session/state.py:442-448:444｜get 要求加载历史，因此返回可供本轮使用的草稿。只需要控制信息的调用可以用 get_header。区别在于后者没有供模型延续对话的完整消息列表。
- 提前保存｜nanobot/agent/loop.py:2241-2248:2242｜nanobot/session/state.py:672-675:674｜允许持久化的用户轮次会尝试提前写入输入。模型还未回复时，系统已经可以有一份供恢复使用的记录。看到用户输入已保存，仍要检查本轮是否结束。
- 提交结果｜nanobot/agent/loop.py:2340-2346:2343｜nanobot/session/state.py:676-680:680｜允许提交时，finish_turn 清除待处理标识和恢复检查点，再提交组装好的会话。这一步保存 A 的对话。要让 B 获得偏好，还需查看共享工作区中的记忆。

## 从归档到日志

- 区分文件｜nanobot/agent/memory.py:63-74:67｜nanobot/agent/memory.py:218-223:222｜MemoryStore 以工作区为根，分别管理 MEMORY.md、历史日志与游标。write_memory 会写入整份长期记忆。不要把每次聊天完成都理解成重写这份文件。
- 归档摘要｜nanobot/agent/memory.py:955-962:961｜nanobot/agent/memory.py:295-304:302｜这里只追踪一次成功生成摘要的归档。允许持久化且摘要不等于占位值时，程序会追加历史。记录包含游标、时间和内容，有会话键时还会记录来源。
- 保持顺序｜nanobot/agent/memory.py:298-308:301｜tests/agent/test_memory_store.py:62-72:72｜分配游标和追加记录共用一把锁，避免并发写入分到相同序号。关联测试从空日志依次追加三次，最后的游标为 3。它表示日志位置，和会话键各有用途。

## 整理与复用

- 选取增量｜nanobot/agent/memory.py:514-522:519｜nanobot/agent/memory.py:524-531:528｜Dream 先读取上次处理到的位置。若上次是 2，现有有效记录为 1、2、3，本次只处理 3。生成的提示包含待阅读日志的文件路径及行号范围。没有新增记录时返回 None。
- 限定工具｜nanobot/agent/dream.py:34-45:42｜nanobot/agent/memory.py:559-570:560｜有待处理内容时，Dream 使用专用会话和受限工具。它可以整理工作区记忆、用户资料等指定文件。是否把「日报请用中文」保留下来，取决于本次整理实际写入了什么。
- 推进游标｜nanobot/agent/dream.py:46-51:47｜nanobot/agent/memory.py:592-599:599｜只有回复元数据中的停止原因等于 completed 才会推进处理游标。若运行超限，尚未确认的记录仍可在后续整理时重新读取。游标推进本身也不能证明某条偏好已经写入。
- 注入新会话｜nanobot/agent/context.py:111-117:114｜tests/agent/test_memory_store.py:18-23:23｜当 B 使用同一份记忆、允许引入记忆，且 MEMORY.md 有非模板内容时，构建器才会把它加入提示。如果里面有日报语言偏好，B 就可以看到它，无须读取 A 的整段历史。

## 动手验证

运行以下隔离测试，核对新会话创建、记忆读写与 Dream 的处理进度。实验不需要修改日常使用的记忆文件。

```bash
python -m pytest -q tests/session/test_session_async.py tests/agent/test_memory_store.py tests/agent/test_dream_run.py -k 'missing_get or cursor or write_and_read_memory or dream_run'
```

<details>
<summary>如何判断 B 知道某个偏好是因为复用了会话，还是共享了长期记忆？</summary>

先确认 A 和 B 的会话键不同。再检查两者使用的记忆工作区、MEMORY.md 的实际内容和 include_memory。仅凭模型回答相同，无法判断信息来源。

</details>

<details>
<summary>上次 Dream 游标为 2，第三条记录整理时超限，下一次从哪里开始？</summary>

超限不会把处理游标推进到 3。只要第 3 条记录仍有效且保留在日志中，下次构建待处理范围时仍会选中它。

</details>
