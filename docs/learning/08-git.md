# 第八课 · 从一次 Git 提交追踪命令回执

提交 37c2af8ff 修复了延迟回执的顺序和会话归属。跟着 /dream 的两条消息，学习怎样从文件统计、代码差异和回归测试还原一次修复。

## 确定提交范围

- 锁定基线｜nanobot/command/builtin.py:289-295:294｜nanobot/command/router.py:71-76:76｜运行 git show --stat 37c2af8ff，确认改动涉及 16 个文件，新增 263 行、删除 40 行。先找启动后台工作的命令，再看它依赖的新字段 after_reply。把命令确认和后台完成分别记为两件事。
- 对比父提交｜nanobot/command/builtin.py:268-276:272｜nanobot/command/builtin.py:286-295:294｜与父提交 db9343395 比较，旧实现直接创建任务，新实现只登记回调。定义异步函数、登记函数和真正启动任务是三个时间点。若后台任务非常快，旧实现在确认消息尚未发布时就可能发出完成通知。
- 从测试反推｜tests/agent/test_loop_save_turn.py:271-281:272｜tests/agent/test_loop_save_turn.py:282-291:284｜新增测试把 Dream 替换成立即返回无输入的函数，再让发布过程主动让出一次执行机会。这会放大顺序竞争。参数表中的 queued、inline、direct 提醒我们要逐条追查命令入口。

## 追踪三条路径

- 交接回调｜nanobot/agent/loop.py:2113-2120:2119｜nanobot/agent/turn_delivery.py:210-215:214｜命令产生回复后，框架把结果放入 ctx.outbound，同时将 after_reply 交给当前轮次的投递对象。查找 after_command_reply 的读取位置，就能知道谁负责触发后台任务。
- 队列消息｜nanobot/agent/loop.py:1622-1629:1625｜tests/agent/test_loop_save_turn.py:296-306:300｜队列路径先等待 delivery.complete，然后在已有回复和回调时启动任务。测试通过 run_session 进入队列，按顺序从总线取出确认和完成消息。
- 内联命令｜nanobot/agent/loop.py:913-920:918｜tests/agent/test_loop_save_turn.py:299-306:302｜内联路径直接等待 publish_outbound，之后调用 ctx.after_reply。这里能证明的是发布顺序，客户端何时收到消息还取决于传输层。
- 直接调用｜nanobot/agent/loop.py:2650-2656:2653｜tests/agent/test_loop_save_turn.py:295-306:297｜直接路径在 _process_message 返回后调度后台工作，并将确认作为返回值交给调用者。此处没有等客户端确认收件。测试从函数返回值读取 dream.started，再从总线读取 dream.no_input。

## 检查回执归属

- 区分两个标识｜nanobot/command/builtin.py:286-292:291｜nanobot/webui/outbound_delivery.py:509-516:513｜完成通知带独立 notification_id。WebUI 用它标记新一轮投递，避免沿用已结束命令的序号。chat_id 仍决定面向哪个聊天，历史代次还会约束允许写入的会话版本。
- 先保存再分发｜nanobot/webui/outbound_delivery.py:516-526:522｜nanobot/webui/transcript.py:400-408:404｜同时携带通知 ID 和历史代次的回执会检查保存结果。写入时传入 expected_generation，防止旧通知进入重置后的历史。若保存返回失败，代码提前退出，跳过实时分发。
- 识别可重试错误｜nanobot/webui/outbound_delivery.py:407-415:414｜nanobot/webui/transcript.py:406-414:410｜需要持久化的延迟回执启用 raise_storage_errors。数据库忙、队列满等指定异常会继续向上传递，交给渠道层决定重试。会话冲突不会在这里被当成临时存储故障重新抛出。

## 审查回归证据

- 对照历史代次｜nanobot/channels/websocket/tests/test_restart_control.py:95-103:97｜nanobot/channels/websocket/tests/test_restart_control.py:105-114:110｜同一提交还修改了重启回执。这个独立测试在首次写入时制造故障，其中一种情形同时重置历史。重试仍然携带原代次，重置后订阅者收不到旧回执。下一课再跟踪完整的重启流程。
- 对照消息大小｜nanobot/webui/outbound_delivery.py:403-408:406｜nanobot/webui/transcript.py:256-264:258｜查看同一文件的其他差异。可选结构化结果要同时满足实时帧与历史记录的限制。当两份内容放不下时，程序从两边移除 command_result，保留原本的文本。
- 验收用户体验｜nanobot/channels/websocket/tests/test_command_receipts.py:67-78:75｜nanobot/channels/websocket/tests/test_command_receipts.py:81-89:85｜大日志测试用多字节字符构造两种大小。两种情况下，实时消息与回放都应包含完整差异。只有容量允许时才额外断言结构化字段存在。至此可以分别说明这次提交对顺序、归属和显示完整性的影响。

## 动手验证

在仓库根目录按顺序执行。前两条命令锁定提交范围和最小差异，第三条命令定位回调的定义与调用点，最后运行三个测试组。无需切换分支或配置模型。

```bash
git show --stat 37c2af8ff
git diff db9343395 37c2af8ff -- nanobot/command/builtin.py
git grep -n -E 'after_reply|after_command_reply' 37c2af8ff -- nanobot/agent nanobot/command
python -m pytest -q tests/agent/test_loop_save_turn.py nanobot/channels/websocket/tests/test_restart_control.py nanobot/channels/websocket/tests/test_command_receipts.py -k 'fast_dream_finishes_after_the_command_acknowledgement or restart_completion_after_gateway_start or large_dream_log_delivers_and_replays_the_full_diff'
```

<details>
<summary>为什么只看命令里改动的一行，无法确认修复覆盖了所有入口？</summary>

登记回调只能证明启动被推迟。还要找到队列、内联和直接路径的触发位置，确认每条路径都能拿到确认回复并调度后台任务，再用三组参数检查两条回执的顺序。

</details>

<details>
<summary>写一段提交分析，至少应该包含哪些证据？</summary>

指出父提交直接创建任务可能造成的顺序竞争，列出回调登记和触发点，并引用两条断言。对历史归属另列原代次重试和重置后无消息的测试。不要把一次内存总线测试解释成所有客户端已完成收件。

</details>
