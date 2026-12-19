# 第二课 · 从程序启动到第一条回复

以已配置模型、普通文本、无需调用工具的单次 CLI 请求为例。按执行顺序阅读，每步的两处行号分别对应主代码和关联代码。网页只回放源码，不会调用模型。

```bash
python -m nanobot agent -m "你好"
```

## 启动与分发

- 模块入口｜__main__:1-4:4｜cli/entry:85-88:87｜Python 执行包的 __main__.py，调用导入的 main。切到关联代码，看 main 如何从 sys.argv 取得 agent、-m 和「你好」。
- 进入分发｜cli/entry:98-104:101｜cli/entry:115-119:117｜正常命令先取得运行期间的安装访问权限，再进入 _dispatch。它整理命令行参数。若安装正忙，这里可能先退出，此时还没有模型请求。
- 选择 CLI｜cli/entry:33-43:38｜cli/entry:137-147:147｜显式 agent 搭配 -m 会使原生 TUI 候选检查返回 False。本例也没有使用根命令别名，因此落到完整的 Typer 应用 app()。
- 参数绑定｜cli/agent:53-57:54｜cli/commands:364-368:366｜Typer 注册了名为 agent 的命令。-m 把「你好」绑定到 message，-s、-w 和 -c 可以分别指定会话、工作区和配置文件。

## 组装运行环境

- 读取配置｜cli/agent:80-86:81｜cli/agent:124-127:127｜加载配置并解析工作区。message 已有值，跳过原生终端界面，在数据访问上下文中进入 _run_classic。
- 建立适配器｜cli/agent:160-168:163｜cli/agent:170-180:178｜没有指定会话时默认使用 cli:direct。make_provider 创建模型适配器。接着同步工作区模板，创建消息总线、定时服务和工具注册表。此时还没发送「你好」。
- 组装主循环｜cli/agent:185-194:186｜cli/agent:176-180:180｜把配置、总线、适配器和工具注册表传给 AgentLoop。MCP 也使用这份工具注册表，连接成功后注册的能力可供本轮使用。
- 运行一次｜cli/agent:255-263:258｜cli/agent:282-286:285｜先定义异步函数 run_once，随后由 asyncio.run 启动它。函数先连接已配置的 MCP 服务，再准备终端渲染器。文件中定义的位置早于实际调用的位置。

## 接收第一条消息

- 直接投递｜cli/agent:264-270:264｜agent/loop:2604-2609:2604｜CLI 把文本、会话标识和流式回调直接交给 process_direct。这里把字符串包装成 InboundMessage。单次命令无需等待后台消息队列分发。
- 锁定会话｜agent/loop:2608-2614:2614｜agent/loop:2650-2655:2652｜运行器按会话键取得锁，避免同一会话的请求同时修改历史。在锁内调用 _process_message，待结果返回后再转换成文本消息。
- 读取历史｜agent/loop:1827-1834:1834｜agent/loop:1898-1902:1900｜普通请求通过 state.get 取得会话。默认会话可能已有历史。恢复和压缩阶段之后检查命令，命令若被处理，可以提前返回。普通问候继续进入构建阶段。
- 准备上下文｜agent/loop:2241-2246:2242｜agent/loop:2253-2255:2255｜需要持久化的用户轮次会尝试提前保存输入，随后构造 transcript_input。它携带本轮构建模型上下文所需的材料，后面还需要组装模型消息。

## 模型与回复

- 交给运行器｜agent/loop:1285-1293:1285｜agent/runner:379-390:385｜_run_turn 经 _run_agent_loop 调用 AgentRunner.run。这里传入结构化的 transcript_input 和构建器。第一课的模拟测试直接传 initial_messages，两条路径在运行器中汇合。
- 请求模型｜agent/runner:1001-1006:1005｜agent/runner:525-533:533｜这里才调用适配器的 chat_stream_with_retry。模型可能返回文本或工具请求。本例假设返回普通文本，若请求工具，可回到第一课跟踪执行循环。
- 保存本轮｜agent/loop:1903-1908:1905｜agent/loop:2340-2345:2343｜模型运行结束后，普通对话依次进入保存与回复阶段。保存逻辑清理待处理标志和检查点，在允许持久化时提交会话。流式文本可能已经显示。
- 返回终端｜agent/loop:2368-2374:2368｜cli/agent:271-281:271｜最终文本、停止原因和流式状态组成出站消息，经 process_direct 返回。若渲染器尚未输出流式内容，CLI 再打印完整回复，避免重复显示。
- 释放资源｜cli/agent:282-285:283｜cli/agent:205-209:209｜run_once 的 finally 调用清理函数，关闭 AgentLoop 和 MCP 连接。单次命令到此结束。下次使用相同会话键时，仍可以读取已保存的历史。

## 动手验证

在仓库开发环境运行已有入口与单次消息测试。它们分别验证命令分发和模拟运行环境中的行为，实际模型回复取决于你的配置。

```bash
python -m pytest -q tests/cli/test_entry.py tests/cli/test_commands.py -k one_shot
```

<details>
<summary>为什么创建了消息总线，第一条消息却没有排队？</summary>

总线是运行环境中的共享组件。单次命令在 run_once 中直接等待 process_direct，经典交互模式另行启动 agent_loop.run 消费消息。

</details>

<details>
<summary>如何判断问题出在启动还是模型请求？</summary>

对照第 6 步和第 14 步。创建适配器时失败，先检查配置。已到 chat_stream_with_retry 再检查实际模型、服务连接和响应。

</details>
