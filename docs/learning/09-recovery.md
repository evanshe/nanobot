# 第九课 · Gateway 重启与消息恢复

在 WebUI 聊天框输入 /restart，连接断开后再连回来，完成通知应该出现在哪里？沿着同一条命令，比较正常重连、设置页操作、存储忙和重置会话四类情况。

## 发起重启

- 区分来源｜nanobot/channels/websocket/tests/test_restart_control.py:53-62:57｜nanobot/channels/websocket/tests/test_restart_control.py:155-163:162｜两个入口发出的文本都是 /restart。设置页使用专门的控制标识，渠道把它记入消息元数据。只看命令文本无法判断是否应该写入聊天历史。
- 留下投递地址｜nanobot/command/builtin.py:97-104:100｜nanobot/utils/restart.py:56-63:62｜命令处理器把渠道、聊天 ID、开始时间和元数据写入环境变量，供下一进程读取。WebSocket 只保留指定字段。其中的历史代号标识这一次会话历史，稍后用来防止旧通知进入重置后的对话。
- 区分两次回复｜nanobot/command/builtin.py:115-123:123｜nanobot/command/builtin.py:106-114:107｜处理器安排后台任务后立即返回“正在重启”。后台任务先等待一秒，再按平台和运行模式选择替换或启动进程。用户收到第一条回执，只能确认命令已受理。

## 恢复连接

- 读取一次通知｜nanobot/channels/manager.py:635-645:642｜nanobot/utils/restart.py:78-85:80｜新进程安排渠道启动后，管理器读取并移除通知变量。重复读取拿不到同一份通知。环境变量只负责这个进程交接，独立启动且未继承变量的实例不会自动补发。
- 等待目标就绪｜nanobot/channels/manager.py:655-665:662｜nanobot/utils/restart.py:29-36:35｜等待消息入口开放，再查目标渠道。显式 WebUI 聊天重启需要有效历史代号，设置页控制操作会被跳过。符合条件的通知还需等目标渠道运行，超过期限会放弃。
- 检查未决状态｜nanobot/channels/websocket/tests/test_restart_control.py:70-78:78｜nanobot/channels/websocket/tests/test_restart_control.py:49-56:55｜另看客户端重连。测试在旧会话中保存“等待用户确认”的状态，换用新会话管理器并重新订阅后，attached 事件仍携带原状态。重启成功并不能证明中断前的工具已完成，不能据此自动重跑。

## 投递与重试

- 生成完成通知｜nanobot/channels/manager.py:676-683:680｜nanobot/utils/restart.py:39-45:44｜管理器向原渠道和聊天地址发送新的命令结果，沿用原元数据，另建通知 ID。开始时间可解析时显示耗时，缺少有效时间时仍能报告完成。
- 先写历史｜nanobot/webui/outbound_delivery.py:407-415:414｜nanobot/webui/transcript.py:402-413:404｜持久聊天中的延迟回执在分发前先追加历史，并传入原来的 expected_generation。可重试的存储异常向上传递。会话已重置时，历史代号不匹配，不能改用新代号强行写入。
- 应对数据库忙｜nanobot/channels/manager.py:1177-1188:1181｜nanobot/channels/websocket/tests/test_restart_control.py:89-100:99｜测试让第一次追加历史遇到数据库锁定。发送逻辑先判断异常能否重试，带截止时间时还要检查剩余时间。这里重试的是结果投递，重启命令本身不再执行。

## 核对消息归属

- 重置期间重试｜nanobot/channels/websocket/tests/test_restart_control.py:105-114:110｜nanobot/channels/websocket/tests/test_restart_control.py:93-103:97｜比较 busy 与 reset_during_retry。两组都尝试两次，且两次使用同一历史代号。后者在重试前重置会话，所以订阅者收不到旧回执，新历史也保持为空。
- 对照实时与回放｜nanobot/channels/websocket/tests/test_restart_control.py:115-122:118｜nanobot/channels/websocket/tests/test_restart_control.py:123-128:128｜正常路径中，完成通知是单独的消息事件，拥有新的轮次 ID。重放历史应先出现受理回执，再出现完成通知。后者的轮次、顺序、文本及命令结果必须和实时推送一致。
- 验证设置页｜nanobot/channels/websocket/tests/test_restart_control.py:168-176:174｜nanobot/channels/websocket/tests/test_restart_control.py:41-46:43｜设置页可以看到临时的重启提示，但原聊天记录和会话列表保持不变。关联代码拦截了后台任务，测试只模拟进程交接，运行它不会真正重启当前网关。

## 动手验证

在仓库根目录激活开发环境，执行以下命令。先预测五个参数化场景各自的结果，再用详细输出确认分支。

```bash
python -m pytest -v nanobot/channels/websocket/tests/test_restart_control.py -k "restart_completion_after_gateway_start or settings_restart_does_not_create_or_change_chat_history"
```

基线预期 9 项通过。给五个场景分别记下是否收到完成消息、是否写入重放历史以及是否发生重试。另四项覆盖不同的设置页历史初始条件。

<details>
<summary>自测一 · 哪两个场景能看到完成通知？</summary>

typed 和 busy。前者正常送达，后者在短暂的数据库锁定解除后送达。settings 只需要临时控制提示，reset 和 reset_during_retry 都已切换到新的会话历史。

</details>

<details>
<summary>自测二 · 如果实现改为重试前重新读取最新历史代号，会破坏什么？</summary>

旧通知可能写入新对话。reset_during_retry 场景要求两次尝试使用相同的历史代号，并断言当前订阅连接与新历史均没有旧回执。

</details>
