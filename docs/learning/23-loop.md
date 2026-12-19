# 第二十三课 · 独立实现 AgentLoop

用一个同步循环串起离线模型和临时 Git 仓库。先重放第一课的正常调用，再观察两种独立的停止条件。计数器分别回答「模型请求了几次」和「工具真正执行了几次」。

## 准备一次请求

- 组装依赖｜docs/learning/labs/lesson23.py:18-23:22｜docs/learning/labs/mybot/loop.py:9-14:11｜实验程序把临时仓库绑定到工具，再把注册表、模型和用户问题交给 run。默认最多请求模型 4 次、执行工具 2 次，两个上限都只对这一次 run 生效。
- 保护历史｜docs/learning/labs/mybot/loop.py:13-18:15｜docs/learning/labs/lesson24.py:22-27:26｜先深拷贝已有消息，再追加本次输入。这样即使中途报错，调用者原有的历史也保留原样。下一课会用同一个会话连续提问并验证这个性质。
- 询问模型｜docs/learning/labs/mybot/loop.py:20-26:21｜docs/learning/labs/mybot/offline.py:18-25:25｜每轮把消息副本和工具定义传给 complete。首次输入「查看工作树」时，离线模型提出 git_snapshot 请求。此时模型请求数为 1，工具执行数仍为 0。

## 处理一批工具请求

- 整批核算｜docs/learning/labs/mybot/loop.py:28-34:28｜docs/learning/labs/lesson23.py:34-39:36｜如果这批调用全部执行后会超额，直接返回 max_tools。实验故意让模型一次请求两个工具调用，却只给一次额度。额外检查 events 为空，证明没有先执行其中一个。
- 校验编号｜docs/learning/labs/mybot/loop.py:30-36:32｜docs/learning/labs/lesson23.py:41-49:43｜单次 run 内用 seen 跟踪编号。先检查整批编号，再进入工具执行阶段。重复或空白编号触发 ValueError。这里的预检只覆盖额度与编号，后续某个工具自身失败时，之前完成的操作不会自动回滚。
- 记录请求｜docs/learning/labs/mybot/loop.py:35-43:39｜docs/learning/labs/mybot/core.py:8-18:12｜内部 Call 使用字典表达参数，写入对话时把 arguments 编为 JSON 字符串。工具名称、编号和参数一起放进 assistant 消息，下一轮模型可以追溯工具结果的来源。
- 关联结果｜docs/learning/labs/mybot/loop.py:43-47:47｜docs/learning/labs/mybot/core.py:62-67:67｜注册表逐个检查名称与空参数约定，然后执行函数。成功返回后，计数器加一，工具消息把原来的 id 写入 tool_call_id。执行异常直接交给调用者处理。

## 看懂停止原因

- 正常结束｜docs/learning/labs/mybot/loop.py:20-26:26｜docs/learning/labs/lesson23.py:22-27:25｜第二次模型请求收到工具结果，返回非空文本，循环以 completed 结束。对照实验中的四条消息，依次是提问、工具请求、工具结果、最终回复。两条中间消息通过同一编号配对。
- 请求用尽｜docs/learning/labs/lesson23.py:29-32:31｜docs/learning/labs/mybot/loop.py:43-49:49｜把请求上限降到 1，第一轮仍可查询 Git，随后循环没有额度再请模型总结。结果中的最后一条消息来自工具，reason 为 max_requests。这个最小循环严格遵守请求上限，没有额外收尾请求。
- 区分两种上限｜docs/learning/labs/lesson23.py:29-39:37｜docs/learning/labs/mybot/core.py:21-27:26｜比较两次受限实验。请求用尽时已经执行一次查询，工具额度不足时一次也没执行。记录 reason、requests、executions 三个字段，可以判断下一次调整哪项限制。

## 动手验证

从仓库根目录运行，使用 Python 3.11 及以上版本和 Git。实验在临时目录中创建仓库，无需密钥。

```bash
python docs/learning/run.py 23
```

预期正常场景请求模型 2 次、执行工具 1 次。请求上限为 1 时停在工具消息，工具额度不够时整批拒绝，重复或空白编号也不会触发探针工具。

**变式练习**　在第 29 行将 max_requests 设为 0，预测模型与工具计数，改写后续两条断言，验证最后一条消息来自用户。完成后恢复原值。

<details>
<summary>如果 max_tools 为 0，还能直接回答问题吗？</summary>

可以。只要还有请求额度且模型直接返回非空文本，就会先走 completed 分支。例如离线模型收到 history 时可以直接从对话中提取历史请求。

</details>

<details>
<summary>第一课超限时可能出现第三次模型请求，这里的请求上限也允许额外请求吗？</summary>

这里的循环按 max_requests 限制所有模型调用。第一课讨论的 nanobot 有额外的禁用工具收尾逻辑，两者约束的计数不同。

</details>
