# 第三课 · CLI、WebUI 与消息总线

同样发送一句 hello，为什么单次命令可以直接拿到结果，网页却要携带会话和轮次标识？本课对照三种入口，再沿一条普通 WebUI 消息追到出站队列。

## 对比三个入口

- 单次命令｜nanobot/cli/agent.py:264-271:264｜nanobot/agent/loop.py:2650-2655:2652｜agent -m 将文本和 session_id 直接交给 process_direct，调用方等待返回值。关联代码显示它在内部调用 _process_message。记住这个函数，网页请求稍后也会到达这里。
- 经典终端｜nanobot/cli/agent.py:414-422:414｜nanobot/cli/agent.py:318-323:320｜在经典交互模式下，程序先启动后台消费任务，再将用户输入包装为 InboundMessage 放入总线。这里特指 --classic，默认原生 TUI 另有入口。
- 网页输入｜nanobot/channels/websocket/runtime.py:837-846:845｜nanobot/channels/websocket/tests/test_websocket_channel.py:1034-1044:1042｜WebSocket 收到数据后解析消息。测试里的 hello 发往 chat-1，这一次操作标记为 turn-1。后续同一个聊天可以继续发送新轮次，聊天标识保持不变。

## 规范入站消息

- 传递字段｜nanobot/webui/inbound_commands.py:915-924:918｜nanobot/channels/websocket/runtime.py:434-443:434｜网页命令处理器把已处理的文本、媒体和元数据交给传输层。WebSocket 适配器接着调用渠道共用的 _handle_message，把浏览器协议细节留在入口处。
- 检查权限｜nanobot/channels/base.py:343-348:344｜nanobot/channels/base.py:373-383:379｜先确认允许谁发送，默认按 sender_id 检查。访问被拒绝时会提前返回。通过检查后，支持流式输出的渠道会为消息添加 _wants_stream。
- 标识会话｜nanobot/bus/events.py:37-46:46｜nanobot/channels/websocket/tests/test_websocket_channel.py:1046-1053:1050｜没有显式覆盖时，用渠道名和聊天标识组成会话键。这里是 websocket:chat-1。测试同时核对 webui_turn_id 为 turn-1，说明同一会话里仍能分辨不同请求。
- 进入总线｜nanobot/channels/base.py:387-397:397｜nanobot/bus/queue.py:38-46:42｜渠道发布消息。总线先检查运行时是否接收新任务，再立即入队。发布完成只代表消息已入队，模型尚未必开始工作。

## 调度与投递

- 等待输入｜nanobot/agent/loop.py:1387-1397:1392｜nanobot/agent/loop.py:1411-1416:1413｜AgentLoop.run 等待消息，拿到后调用 _dispatch_inbound。这里的一秒超时约束等待队列的时间，模型生成回复可以花更久。
- 会话排队｜nanobot/agent/loop.py:1519-1527:1526｜nanobot/agent/loop.py:1535-1545:1537｜普通消息到达会话队列时，如果该队列已存在就追加。否则创建 SessionInbox 并启动消费任务。随后 next_turn 选择待处理输入，再交给 _dispatch_one。
- 汇合处理｜nanobot/agent/loop.py:1617-1626:1620｜nanobot/agent/loop.py:1903-1908:1904｜两条路径在 _process_message 汇合。普通对话依次构建上下文、运行、保存、准备回复。渠道路径还要调用 delivery.complete 来安排投递。
- 发布回复｜nanobot/agent/turn_delivery.py:385-392:392｜nanobot/bus/queue.py:48-52:52｜以带有最终文本的正常回复为例，投递器补充路由信息，再把回复写入 outbound 队列。这个动作与客户端实际显示回复之间仍有传输步骤。
- 选择渠道｜nanobot/channels/manager.py:968-976:973｜nanobot/channels/manager.py:980-987:986｜ChannelManager 按 msg.channel 找到适配器，通过相应检查后安排发送。诊断网页收不到回复时，依次核对渠道、chat_id 和 turn_id，区分路由错误与轮次显示错误。

## 动手验证

先预测消息会带哪些标识，再运行两个用例。一个模拟网页消息，另一个模拟普通 WebSocket 消息。测试使用模拟总线，在发布边界检查入站对象，无需连接模型。

```bash
python -m pytest -q nanobot/channels/websocket/tests/test_websocket_channel.py -k 'webui_message_envelope_marks_inbound_metadata or plain_websocket_message_does_not_mark_webui'
```

<details>
<summary>同一个用户连续发两次 hello，能靠文本判断它们属于同一轮吗？</summary>

不能。先用会话键定位聊天，再比较轮次标识。同样的内容可能对应两次独立请求。第 6 步的测试展示了这两个层次。

</details>

<details>
<summary>单次 CLI 正常，WebUI 没有回复，先查什么？</summary>

先查 WebSocket 入口的权限及发布记录，再查会话队列有没有消费消息。若共享处理逻辑已经生成结果，继续核对出站队列和目标渠道。

</details>
