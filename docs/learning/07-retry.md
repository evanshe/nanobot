# 第七课 · Agent 循环、重试与异常处理

同样是三次模型请求，为什么有时只算一轮，有时需要多轮？用空回复、无效工具名和异常退出三个独立实验，找出每次重试的触发条件和停止边界。

## 看懂循环

- 读轮次预算｜nanobot/agent/runner.py:478-489:482｜tests/agent/test_runner_core.py:707-716:712｜iteration 从 −1 开始，进入循环后才加一。普通轮次受 max_iterations 限制，还要检查后续输入和继续执行的条件。关联测试只给一轮预算，先猜它能发几次模型请求。
- 找请求边界｜nanobot/agent/runner.py:1001-1007:1005｜tests/agent/test_runner_core.py:686-696:687｜在调用适配器前后检查取消状态。测试替换了 chat_stream_with_retry，每次进入这个方法就记一笔。这里统计的是运行器发起的模型请求，无法据此推断真实服务内部的网络重试次数。
- 区分执行次数｜nanobot/agent/runner.py:648-657:657｜tests/agent/test_runner_core.py:724-734:731｜成功执行工具后会清空连续空回复计数并进入下一轮。对照测试发现，三次请求却没有执行任何工具。这提醒我们要分开记录循环轮数、模型请求数和实际工具执行数。

## 空回复如何恢复

- 筛选空文本｜nanobot/agent/runner.py:666-673:669｜tests/agent/test_runner_core.py:788-799:790｜切换到连续两次空回复的实验。运行器先让钩子整理文本，再检查结束原因。只有普通空白回复进入此重试分支，错误、长度截断、拒绝和内容过滤另行处理。
- 第一回重试｜nanobot/agent/runner.py:673-684:684｜nanobot/agent/runner.py:98-101:99｜第一次空回复让计数变为 1，小于阈值 2。运行器结束当前流和本轮钩子，continue 回到外层循环，再检查轮次预算。阈值 2 包含第一次空回复。
- 禁用工具收尾｜nanobot/agent/runner.py:691-702:694｜nanobot/agent/runner.py:1315-1322:1317｜本例预算充足，第二次仍为空，于是追加收尾提示并通过 _request_no_tools 请求现有材料能支持的答案。收尾请求的用量单独计入 round_usages。
- 核对停止条件｜tests/agent/test_runner_core.py:816-827:820｜tests/agent/test_runner_core.py:854-862:860｜普通空回复测试里第三次请求禁用工具，最终得到文本。切到关联测试，模型明确拒绝或触发内容过滤且文本为空，运行器只请求一次，停止原因为 empty_final_response。

## 无效工具名

- 丢弃坏请求｜nanobot/agent/runner.py:1264-1271:1267｜nanobot/agent/runner.py:1278-1285:1282｜回到第一阶段的单轮实验。工具名为空时，该调用会被剔除，同时清空可能仍含无效调用的候选状态，防止下一轮重放。保留下来的合法调用仍可使用。
- 限制纠正次数｜nanobot/agent/runner.py:1206-1215:1209｜nanobot/agent/runner.py:1215-1224:1221｜所有调用均被剔除、原始结束原因表示请求工具、且此前未纠正时，运行器再调用一次 _request_model。传入 malformed_retry=True 让下一次失败走另一条路径，避免递归重试。
- 合并单轮用量｜nanobot/agent/runner.py:1233-1244:1236｜tests/agent/test_runner_core.py:724-734:734｜第二次工具名仍为空，第三次请求禁用工具。模拟输入用量 10、20、30 合计 60，输出 1、2、3 合计 6。三次请求都发生在同一轮内部，测试只断言一条合并后的轮次用量。

## 异常如何退出

- 模型返回错误｜nanobot/agent/runner.py:838-849:845｜tests/agent/test_runner_core.py:531-536:536｜当适配器返回 finish_reason 为 error 的响应，运行器为用户选择错误提示，并在模型消息里写入占位内容。关联测试还核对了特定可恢复情形下保留的服务商状态。
- 抛出异常｜nanobot/agent/runner.py:314-322:322｜tests/agent/test_runner_hooks.py:604-608:606｜如果运行过程中直接抛出 RuntimeError，外层记录异常并调用 on_error，再把原异常向上传递。测试检查 before_run、on_error、on_finally 的顺序，方便定位失败时哪个环节仍能清理资源。
- 用户取消｜nanobot/agent/runner.py:337-345:341｜tests/agent/test_runner_hooks.py:681-690:689｜取消请求单独处理。运行器标记 cancelled、清空 error 并重新抛出 CancelledError。测试中的清理钩子仍会执行，普通错误钩子没有收到事件。

## 动手验证

在仓库根目录运行模拟测试，无需模型密钥。先写下两组实验的请求次数、工具执行次数和用量记录条数，再检查断言。

```bash
python -m pytest -q tests/agent/test_runner_core.py tests/agent/test_runner_hooks.py -k 'malformed_retry_and_no_tools_recovery or retries_empty_final_response_with_summary_prompt or does_not_retry_blank_policy_terminal or preserves_last_completed_provider_state_on_model_error or calls_on_error_and_finally_for_unhandled_exception or does_not_report_cancellation_as_error'
```

<details>
<summary>两组实验都请求三次，怎样从用量记录中区分？</summary>

无效工具名实验在一次模型请求函数的内部完成纠正与收尾，三次用量合并为一条。空回复实验经过外层循环，还单独记录收尾用量，留下三条记录。两组实验都没有实际执行工具。

</details>

<details>
<summary>收到用户取消后，能否把它当作模型错误继续重试？</summary>

这里的取消会向调用方传播。自研助手应让资源清理完成，同时保留取消语义，避免用户点停后再次触发工作。

</details>
