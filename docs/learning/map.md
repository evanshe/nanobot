## 从问题进入源码

| 我想知道 | 先打开 | 再追踪 | 动手验证 |
|---|---|---|---|
| 命令从哪里开始？ | [入口](SOURCE/nanobot/__main__.py) | [CLI](SOURCE/nanobot/cli/agent.py) | 找到 process_direct |
| 谁接收消息？ | [消息结构](SOURCE/nanobot/bus/events.py) | [AgentLoop](SOURCE/nanobot/agent/loop.py) | 比较直接调用和消息队列 |
| 模型能看到什么？ | [上下文](SOURCE/nanobot/agent/context.py) | [技能](SOURCE/nanobot/agent/skills.py) | 对照历史和本轮输入 |
| 如何选择模型？ | [注册表](SOURCE/nanobot/providers/registry.py) | [路由](SOURCE/nanobot/providers/routing.py) | 切换模型预设 |
| 为什么要多次请求模型？ | [AgentRunner](SOURCE/nanobot/agent/runner.py) | [工具执行](SOURCE/nanobot/agent/tools/execution.py) | [第一课](#lesson) |
| 历史保存在哪里？ | [会话状态](SOURCE/nanobot/session/state.py) | [记忆](SOURCE/nanobot/agent/memory.py) | 比较两个会话 |
| 回执发送给谁？ | [投递](SOURCE/nanobot/agent/turn_delivery.py) | [历史](SOURCE/nanobot/webui/transcript.py) | 重启并查看回执 |
| 如何扩展？ | [工具接口](SOURCE/nanobot/agent/tools/base.py) | [注册表](SOURCE/nanobot/agent/tools/registry.py) | 实现只读 Git 工具 |
