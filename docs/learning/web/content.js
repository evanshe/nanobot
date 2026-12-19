window.LEARN = {
  "courses": {
    "2": {
      "title": "从程序启动到第一条回复",
      "lead": "以已配置模型、普通文本、无需调用工具的单次 CLI 请求为例。按执行顺序阅读，网页只回放源码，不会调用模型。",
      "groups": [
        {
          "title": "启动与分发",
          "items": [
            {
              "name": "模块入口",
              "text": "Python 执行包的 __main__.py，调用导入的 main。切到关联代码，看 main 如何从 sys.argv 取得 agent、-m 和「你好」。",
              "sources": [
                {
                  "path": "nanobot/__main__.py",
                  "start": 1,
                  "end": 4,
                  "focus": 4,
                  "code": "from nanobot.cli.entry import main\n\nif __name__ == \"__main__\":\n    main()"
                },
                {
                  "path": "nanobot/cli/entry.py",
                  "start": 85,
                  "end": 88,
                  "focus": 87,
                  "code": "def main() -> None:\n    \"\"\"Acquire a runtime lease before loading application code.\"\"\"\n    args = _command_args(sys.argv[1:])\n    saved_update = args[:1] == [\"update\"] and any(argument.split(\"=\", 1)[0] == \"--job\" for argument in args[1:])"
                }
              ]
            },
            {
              "name": "进入分发",
              "text": "正常命令先取得运行期间的安装访问权限，再进入 _dispatch。它整理命令行参数。若安装正忙，这里可能先退出，此时还没有模型请求。",
              "sources": [
                {
                  "path": "nanobot/cli/entry.py",
                  "start": 98,
                  "end": 104,
                  "focus": 101,
                  "code": "    diagnostics = args[:1] in ([\"--help\"], [\"-h\"], [\"--version\"], [\"-v\"])\n    stop_or_inspect = args[:2] in ([\"gateway\", \"stop\"], [\"gateway\", \"status\"], [\"gateway\", \"logs\"])\n    with installation_access(allow_incomplete=diagnostics or stop_or_inspect):\n        _dispatch()\nexcept InstallationBusyError as exc:\n    print(str(exc), file=sys.stderr)\n    raise SystemExit(1) from exc"
                },
                {
                  "path": "nanobot/cli/entry.py",
                  "start": 115,
                  "end": 119,
                  "focus": 117,
                  "code": "shell_completion = bool(os.environ.get(\"_NANOBOT_COMPLETE\"))\nagent_args = None if shell_completion else _agent_invocation_args(raw_args)\ndispatch_args = [\"agent\", *agent_args] if agent_args is not None else raw_args\nset_cli_process_identity(dispatch_args)\nconfigure_windows_console()"
                }
              ]
            },
            {
              "name": "选择 CLI",
              "text": "显式 agent 搭配 -m 会使原生 TUI 候选检查返回 False。本例也没有使用根命令别名，因此落到完整的 Typer 应用 app()。",
              "sources": [
                {
                  "path": "nanobot/cli/entry.py",
                  "start": 33,
                  "end": 43,
                  "focus": 38,
                  "code": "def _native_tui_candidate(args: list[str]) -> bool:\n    if not args or args[0] != \"agent\":\n        return False\n    for argument in args[1:]:\n        if argument in {\"--classic\", \"--no-tui\", \"-m\", \"--message\"}:\n            return False\n        if argument.startswith(\"--message=\") or (\n            argument.startswith(\"-m\") and not argument.startswith(\"--\")\n        ):\n            return False\n    return True"
                },
                {
                  "path": "nanobot/cli/entry.py",
                  "start": 137,
                  "end": 147,
                  "focus": 147,
                  "code": "root_agent_alias = agent_args is not None and raw_args[:1] != [\"agent\"]\nif agent_args is not None and (\n    root_agent_alias or _native_tui_candidate(dispatch_args)\n):\n    prog_name = \"nanobot\" if root_agent_alias else \"nanobot agent\"\n    _run_agent(agent_args, prog_name=prog_name)\n    return\n\nfrom nanobot.cli.commands import app\n\napp()"
                }
              ]
            },
            {
              "name": "参数绑定",
              "text": "Typer 注册了名为 agent 的命令。-m 把「你好」绑定到 message，-s、-w 和 -c 可以分别指定会话、工作区和配置文件。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 53,
                  "end": 57,
                  "focus": 54,
                  "code": "def agent(\n    message: str | None = typer.Option(None, \"--message\", \"-m\", help=\"Message to send to the agent\"),\n    session_id: str | None = typer.Option(None, \"--session\", \"-s\", help=\"Session ID\"),\n    workspace: str | None = typer.Option(None, \"--workspace\", \"-w\", help=\"Workspace directory\"),\n    config: str | None = typer.Option(None, \"--config\", \"-c\", help=\"Path to config file\"),"
                },
                {
                  "path": "nanobot/cli/commands.py",
                  "start": 364,
                  "end": 368,
                  "focus": 366,
                  "code": "\n\napp.command(name=\"agent\")(agent)\n\n"
                }
              ]
            }
          ]
        },
        {
          "title": "组装运行环境",
          "items": [
            {
              "name": "读取配置",
              "text": "加载配置并解析工作区。message 已有值，跳过原生终端界面，在数据访问上下文中进入 _run_classic。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 80,
                  "end": 86,
                  "focus": 81,
                  "code": "\"\"\"Chat in the terminal or send one message non-interactively.\"\"\"\nruntime_config = _load_runtime_config(config, workspace)\ntheme = theme.strip().lower()\nif theme not in {\"auto\", \"dark\", \"light\"}:\n    raise typer.BadParameter(\"must be auto, dark, or light\", param_hint=\"--theme\")\nnative_tui = message is None and not classic\nif native_tui:"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 124,
                  "end": 127,
                  "focus": 127,
                  "code": "paths = profile_data_paths(home=get_home_path(), data_dir=get_data_dir(),\n                           config=get_config_path(), workspace=runtime_config.workspace_path)\nwith data_access(paths):\n    _run_classic(runtime_config, message=message, session_id=session_id, markdown=markdown, logs=logs)"
                }
              ]
            },
            {
              "name": "建立适配器",
              "text": "没有指定会话时默认使用 cli:direct。make_provider 创建模型适配器。接着同步工作区模板，创建消息总线、定时服务和工具注册表。此时还没发送「你好」。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 160,
                  "end": 168,
                  "focus": 163,
                  "code": "session_id = session_id or \"cli:direct\"\n\ntry:\n    provider = make_provider(runtime_config)\nexcept ValueError as exc:\n    _print_agent_start_error(exc)\n    raise typer.Exit(1) from exc\n\nsync_workspace_templates(runtime_config.workspace_path)"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 170,
                  "end": 180,
                  "focus": 178,
                  "code": "bus = MessageBus()\n\n# Preserve existing single-workspace installs, but keep custom workspaces clean.\nif is_default_workspace(runtime_config.workspace_path):\n    _migrate_cron_store(runtime_config)\n\ncron_store_path = runtime_config.workspace_path / \"cron\" / \"jobs.json\"\ncron = CronService(cron_store_path)\ntools = ToolRegistry()\nregister_image_generation_tool(runtime_config, tools, workspace=runtime_config.workspace_path)\nmcp_provider = MCPProvider.from_config(runtime_config, tools)"
                }
              ]
            },
            {
              "name": "组装主循环",
              "text": "把配置、总线、适配器和工具注册表传给 AgentLoop。MCP 也使用这份工具注册表，连接成功后注册的能力可供本轮使用。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 185,
                  "end": 194,
                  "focus": 186,
                  "code": "try:\n    agent_loop = agent_loop_class.from_config(\n        runtime_config,\n        bus,\n        provider=provider,\n        cron_service=cron,\n        hook_factories=[create_file_edit_activity_hook],\n        tool_registry=tools,\n        builtin_assembly=install_goal,\n    )"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 176,
                  "end": 180,
                  "focus": 180,
                  "code": "cron_store_path = runtime_config.workspace_path / \"cron\" / \"jobs.json\"\ncron = CronService(cron_store_path)\ntools = ToolRegistry()\nregister_image_generation_tool(runtime_config, tools, workspace=runtime_config.workspace_path)\nmcp_provider = MCPProvider.from_config(runtime_config, tools)"
                }
              ]
            },
            {
              "name": "运行一次",
              "text": "先定义异步函数 run_once，随后由 asyncio.run 启动它。函数先连接已配置的 MCP 服务，再准备终端渲染器。文件中定义的位置早于实际调用的位置。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 255,
                  "end": 263,
                  "focus": 258,
                  "code": "if message is not None:\n    async def run_once() -> None:\n        try:\n            await mcp_provider.connect()\n            renderer = stream_renderer_class(\n                render_markdown=markdown,\n                bot_name=runtime_config.agents.defaults.bot_name,\n                bot_icon=runtime_config.agents.defaults.bot_icon,\n            )"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 282,
                  "end": 286,
                  "focus": 285,
                  "code": "        finally:\n            await _close_runtime()\n\n    asyncio.run(run_once())\nelse:"
                }
              ]
            }
          ]
        },
        {
          "title": "接收第一条消息",
          "items": [
            {
              "name": "直接投递",
              "text": "CLI 把文本、会话标识和流式回调直接交给 process_direct。这里把字符串包装成 InboundMessage。单次命令无需等待后台消息队列分发。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 264,
                  "end": 270,
                  "focus": 264,
                  "code": "response = await agent_loop.process_direct(\n    message,\n    session_id,\n    on_progress=_make_progress(renderer),\n    on_stream=renderer.on_delta,\n    on_stream_end=renderer.on_end,\n)"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2604,
                  "end": 2609,
                  "focus": 2604,
                  "code": "msg = InboundMessage(\n    channel=channel, sender_id=sender_id, chat_id=chat_id,\n    content=content, media=media or [],\n)\n# Share the dispatch lock so direct calls serialize with bus turns.\nlock = self._get_session_lock(session_key)"
                }
              ]
            },
            {
              "name": "锁定会话",
              "text": "运行器按会话键取得锁，避免同一会话的请求同时修改历史。在锁内调用 _process_message，待结果返回后再转换成文本消息。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2608,
                  "end": 2614,
                  "focus": 2614,
                  "code": "# Share the dispatch lock so direct calls serialize with bus turns.\nlock = self._get_session_lock(session_key)\nwith self.bus.admission.activity():\n    temporary_parent = False\n    delivery: TurnDelivery | None = None\n    try:\n        async with lock:"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2650,
                  "end": 2655,
                  "focus": 2652,
                  "code": "kwargs[\"delivery\"] = delivery\ntry:\n    response = await self._process_message(msg, **kwargs)\n    if response is not None and delivery.after_command_reply:\n        delivery.after_command_reply()\n    return as_text_message(response) if response is not None else None"
                }
              ]
            },
            {
              "name": "读取历史",
              "text": "普通请求通过 state.get 取得会话。默认会话可能已有历史。恢复和压缩阶段之后检查命令，命令若被处理，可以提前返回。普通问候继续进入构建阶段。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1827,
                  "end": 1834,
                  "focus": 1834,
                  "code": "    key = session_key or msg.session_key\nif not self.subagents.accepts_result(msg, key):\n    return None\ncommit_session = session is None or session.policy.persist\nif session is None:\n    session = (await self.sessions.state.read(key)\n               if msg.require_existing_session or msg.session_generation is not None\n               else await self.sessions.state.get(key))"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1898,
                  "end": 1902,
                  "focus": 1900,
                  "code": "await self._run_turn_stage(ctx, \"restore\", self._restore_turn)\nawait self._run_turn_stage(ctx, \"compact\", self._compact_session)\nif await self._run_turn_stage(ctx, \"command\", self._dispatch_command):\n    self._log_turn_completion(ctx, outcome=\"command\")\n    return ctx.outbound"
                }
              ]
            },
            {
              "name": "准备上下文",
              "text": "需要持久化的用户轮次会尝试提前保存输入，随后构造 transcript_input。它携带本轮构建模型上下文所需的材料，后面还需要组装模型消息。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2241,
                  "end": 2246,
                  "focus": 2242,
                  "code": "if ctx.kind is TurnKind.USER and ctx.commit_session:\n    ctx.input_persisted_early = await self._persist_user_message_early(\n        ctx.msg,\n        session,\n        runtime_context_blocks=ctx.runtime_context_blocks,\n    )"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2253,
                  "end": 2255,
                  "focus": 2255,
                  "code": "if not session.persisted and ctx.commit_session:\n    await self.sessions.state.prepare_input(session)\nctx.transcript_input = self._build_transcript_input(ctx)"
                }
              ]
            }
          ]
        },
        {
          "title": "模型与回复",
          "items": [
            {
              "name": "交给运行器",
              "text": "_run_turn 经 _run_agent_loop 调用 AgentRunner.run。这里传入结构化的 transcript_input 和构建器。第一课的模拟测试直接传 initial_messages，两条路径在运行器中汇合。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1285,
                  "end": 1293,
                  "focus": 1285,
                  "code": "result = await self.runner.run(AgentRunSpec(\n    initial_messages=None,\n    tools=effective_tools,\n    runtime=runtime,\n    max_iterations=self.max_iterations,\n    max_tool_result_chars=self.max_tool_result_chars,\n    transcript_input=transcript_input,\n    transcript_builder=transcript_builder,\n    hook=hook,"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 379,
                  "end": 390,
                  "focus": 385,
                  "code": "if transcript_input is not None:\n    if spec.initial_messages is not None:\n        raise ValueError(\"provide either transcript_input or initial_messages, not both\")\n    transcript_builder = spec.transcript_builder\n    if transcript_builder is None:\n        raise ValueError(\"transcript_builder is required with transcript_input\")\n    return ContextCompactionState.from_transcript(\n        transcript_input,\n        transcript_builder,\n        consolidate_history,\n        spec.consolidate_provider_compaction,\n    )"
                }
              ]
            },
            {
              "name": "请求模型",
              "text": "这里才调用适配器的 chat_stream_with_retry。模型可能返回文本或工具请求。本例假设返回普通文本，若请求工具，可回到第一课跟踪执行循环。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1001,
                  "end": 1006,
                  "focus": 1005,
                  "code": "if spec.hook is not None:\n    await spec.hook.before_model_request()\nawait emit(\"started\")\n_raise_if_cancelling()\nresponse = await spec.runtime.provider.chat_stream_with_retry(**kwargs)\n_raise_if_cancelling()"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 525,
                  "end": 533,
                  "focus": 533,
                  "code": "assert request_state.messages is not None\nmessages_for_model = request_state.messages\nconversation_state.observe_response(response, messages)\nawait self.context_governor.accept_request(\n    request_state, messages_for_model,\n    raw_boundary=request_message_count,\n)\ncontext.response = response\ncontext.tool_calls = list(response.tool_calls)"
                }
              ]
            },
            {
              "name": "保存本轮",
              "text": "模型运行结束后，普通对话依次进入保存与回复阶段。保存逻辑清理待处理标志和检查点，在允许持久化时提交会话。流式文本可能已经显示。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1903,
                  "end": 1908,
                  "focus": 1905,
                  "code": "await self._run_turn_stage(ctx, \"build\", self._build_turn)\nawait self._run_turn_stage(ctx, \"run\", self._run_turn)\nawait self._run_turn_stage(ctx, \"save\", self._persist_turn)\nawait self._run_turn_stage(ctx, \"respond\", self._prepare_outbound)\nself._log_turn_completion(ctx)\nreturn ctx.outbound"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2340,
                  "end": 2345,
                  "focus": 2343,
                  "code": "self._clear_pending_user_turn(session)\nself._clear_runtime_checkpoint(session)\nif ctx.commit_session:\n    await self.sessions.state.finish_turn(session)\nif not ctx.ephemeral:\n    await self.runtime_event_publisher.session_turn_persisted("
                }
              ]
            },
            {
              "name": "返回终端",
              "text": "最终文本、停止原因和流式状态组成出站消息，经 process_direct 返回。若渲染器尚未输出流式内容，CLI 再打印完整回复，避免重复显示。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2368,
                  "end": 2374,
                  "focus": 2368,
                  "code": "ctx.outbound = self._assemble_outbound(\n    ctx.delivery.delivery_message,\n    cast(str, ctx.final_content),\n    ctx.stop_reason,\n    ctx.streamed_content,\n    turn_latency_ms=ctx.turn_latency_ms,\n)"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 271,
                  "end": 281,
                  "focus": 271,
                  "code": "if not renderer.streamed:\n    await renderer.close()\n    print_kwargs: dict[str, Any] = {}\n    if renderer.header_printed:\n        print_kwargs[\"show_header\"] = False\n    cli_terminal._print_agent_response(\n        response.content if response else \"\",\n        render_markdown=markdown,\n        metadata=response.metadata if response else None,\n        **print_kwargs,\n    )"
                }
              ]
            },
            {
              "name": "释放资源",
              "text": "run_once 的 finally 调用清理函数，关闭 AgentLoop 和 MCP 连接。单次命令到此结束。下次使用相同会话键时，仍可以读取已保存的历史。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 282,
                  "end": 285,
                  "focus": 283,
                  "code": "    finally:\n        await _close_runtime()\n\nasyncio.run(run_once())"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 205,
                  "end": 209,
                  "focus": 209,
                  "code": "async def _close_runtime() -> None:\n    try:\n        await agent_loop.aclose()\n    finally:\n        await mcp_provider.aclose()"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>在仓库开发环境运行已有入口与单次消息测试。它们分别验证命令分发和模拟运行环境中的行为，实际模型回复取决于你的配置。</p>\n<pre><code class=\"language-bash\">python -m pytest -q tests/cli/test_entry.py tests/cli/test_commands.py -k one_shot\n</code></pre>\n<details>\n<summary>为什么创建了消息总线，第一条消息却没有排队？</summary>\n<p>总线是运行环境中的共享组件。单次命令在 run_once 中直接等待 process_direct，经典交互模式另行启动 agent_loop.run 消费消息。</p>\n</details>\n<details>\n<summary>如何判断问题出在启动还是模型请求？</summary>\n<p>对照第 6 步和第 14 步。创建适配器时失败，先检查配置。已到 chat_stream_with_retry 再检查实际模型、服务连接和响应。</p>\n</details>\n"
    },
    "3": {
      "title": "CLI、WebUI 与消息总线",
      "lead": "同样发送一句 hello，为什么单次命令可以直接拿到结果，网页却要携带会话和轮次标识？本课对照三种入口，再沿一条普通 WebUI 消息追到出站队列。",
      "groups": [
        {
          "title": "对比三个入口",
          "items": [
            {
              "name": "单次命令",
              "text": "agent -m 将文本和 session_id 直接交给 process_direct，调用方等待返回值。关联代码显示它在内部调用 _process_message。记住这个函数，网页请求稍后也会到达这里。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 264,
                  "end": 271,
                  "focus": 264,
                  "code": "response = await agent_loop.process_direct(\n    message,\n    session_id,\n    on_progress=_make_progress(renderer),\n    on_stream=renderer.on_delta,\n    on_stream_end=renderer.on_end,\n)\nif not renderer.streamed:"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2650,
                  "end": 2655,
                  "focus": 2652,
                  "code": "kwargs[\"delivery\"] = delivery\ntry:\n    response = await self._process_message(msg, **kwargs)\n    if response is not None and delivery.after_command_reply:\n        delivery.after_command_reply()\n    return as_text_message(response) if response is not None else None"
                }
              ]
            },
            {
              "name": "经典终端",
              "text": "在经典交互模式下，程序先启动后台消费任务，再将用户输入包装为 InboundMessage 放入总线。这里特指 --classic，默认原生 TUI 另有入口。",
              "sources": [
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 414,
                  "end": 422,
                  "focus": 414,
                  "code": "await bus.publish_inbound(\n    InboundMessage(\n        channel=cli_channel,\n        sender_id=\"user\",\n        chat_id=cli_chat_id,\n        content=user_input,\n        metadata={\"_wants_stream\": True},\n    )\n)"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 318,
                  "end": 323,
                  "focus": 320,
                  "code": "async def run_interactive() -> None:\n    await mcp_provider.connect()\n    bus_task = asyncio.create_task(agent_loop.run())\n    turn_done = asyncio.Event()\n    turn_done.set()\n    turn_response: list[Any] = []"
                }
              ]
            },
            {
              "name": "网页输入",
              "text": "WebSocket 收到数据后解析消息。测试里的 hello 发往 chat-1，这一次操作标记为 turn-1。后续同一个聊天可以继续发送新轮次，聊天标识保持不变。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/runtime.py",
                  "start": 837,
                  "end": 846,
                  "focus": 845,
                  "code": "    try:\n        raw = raw.decode(\"utf-8\")\n    except UnicodeDecodeError:\n        self.logger.warning(\"ignoring non-utf8 binary frame\")\n        continue\n\nenvelope = _parse_envelope(raw)\nif envelope is not None:\n    await self._dispatch_envelope(connection, client_id, envelope)\n    continue"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_websocket_channel.py",
                  "start": 1034,
                  "end": 1044,
                  "focus": 1042,
                  "code": "await channel._dispatch_envelope(\n    conn,\n    \"webui-client\",\n    {\n        \"type\": \"message\",\n        \"chat_id\": \"chat-1\",\n        \"content\": \"hello\",\n        \"webui\": True,\n        \"turn_id\": \"turn-1\",\n    },\n)"
                }
              ]
            }
          ]
        },
        {
          "title": "规范入站消息",
          "items": [
            {
              "name": "传递字段",
              "text": "网页命令处理器把已处理的文本、媒体和元数据交给传输层。WebSocket 适配器接着调用渠道共用的 _handle_message，把浏览器协议细节留在入口处。",
              "sources": [
                {
                  "path": "nanobot/webui/inbound_commands.py",
                  "start": 915,
                  "end": 924,
                  "focus": 918,
                  "code": "await self._transport.webui_dispatch_message(\n    sender_id=client_id,\n    chat_id=chat_id,\n    content=dispatch_content,\n    media=media_paths or None,\n    metadata=metadata,\n    is_dm=False,\n    require_existing_session=temporary_policy is not None,\n    session_generation=session_generation,\n)"
                },
                {
                  "path": "nanobot/channels/websocket/runtime.py",
                  "start": 434,
                  "end": 443,
                  "focus": 434,
                  "code": "await self._handle_message(\n    sender_id=sender_id,\n    chat_id=chat_id,\n    content=content,\n    media=media,\n    metadata=metadata,\n    is_dm=is_dm,\n    require_existing_session=require_existing_session,\n    session_generation=session_generation,\n)"
                }
              ]
            },
            {
              "name": "检查权限",
              "text": "先确认允许谁发送，默认按 sender_id 检查。访问被拒绝时会提前返回。通过检查后，支持流式输出的渠道会为消息添加 _wants_stream。",
              "sources": [
                {
                  "path": "nanobot/channels/base.py",
                  "start": 343,
                  "end": 348,
                  "focus": 344,
                  "code": "permission_id = authorization_id if authorization_id is not None else sender_id\nif not self.is_allowed(permission_id):\n    if is_dm:\n        try:\n            code = generate_code(self.name, str(sender_id), on_change=self._pairing_changed)\n        except OSError:"
                },
                {
                  "path": "nanobot/channels/base.py",
                  "start": 373,
                  "end": 383,
                  "focus": 379,
                  "code": "    else:\n        self.logger.warning(\n            \"Access denied for sender {}. \"\n            \"Add them to allowFrom list in config to grant access.\",\n            sender_id,\n        )\n    return False\n\nmeta = metadata or {}\nif self.supports_streaming:\n    meta = {**meta, \"_wants_stream\": True}"
                }
              ]
            },
            {
              "name": "标识会话",
              "text": "没有显式覆盖时，用渠道名和聊天标识组成会话键。这里是 websocket:chat-1。测试同时核对 webui_turn_id 为 turn-1，说明同一会话里仍能分辨不同请求。",
              "sources": [
                {
                  "path": "nanobot/bus/events.py",
                  "start": 37,
                  "end": 46,
                  "focus": 46,
                  "code": "metadata: dict[str, Any] = field(default_factory=dict)\nsession_key_override: str | None = None  # Optional override for thread-scoped sessions\nrequire_existing_session: bool = False\ninput_role: Literal[\"user\", \"system\"] | None = None\nsession_generation: str | None = None  # Trusted identity assigned at session admission\n\n@property\ndef session_key(self) -> str:\n    \"\"\"Unique key for session identification.\"\"\"\n    return self.session_key_override or f\"{self.channel}:{self.chat_id}\""
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_websocket_channel.py",
                  "start": 1046,
                  "end": 1053,
                  "focus": 1050,
                  "code": "msg = bus.publish_inbound.await_args.args[0]\nassert msg.channel == \"websocket\"\nassert msg.chat_id == \"chat-1\"\nassert msg.metadata[\"webui\"] is True\nassert msg.metadata[\"webui_turn_id\"] == \"turn-1\"\nassert msg.metadata[\"_wants_stream\"] is True\nlines = history.read(\"websocket:chat-1\")\nassert len(lines) == 1"
                }
              ]
            },
            {
              "name": "进入总线",
              "text": "渠道发布消息。总线先检查运行时是否接收新任务，再立即入队。发布完成只代表消息已入队，模型尚未必开始工作。",
              "sources": [
                {
                  "path": "nanobot/channels/base.py",
                  "start": 387,
                  "end": 397,
                  "focus": 397,
                  "code": "    sender_id=str(sender_id),\n    chat_id=str(chat_id),\n    content=content,\n    media=media or [],\n    metadata=meta,\n    session_key_override=session_key,\n    session_generation=session_generation,\n    require_existing_session=require_existing_session,\n)\n\nawait self.bus.publish_inbound(msg)"
                },
                {
                  "path": "nanobot/bus/queue.py",
                  "start": 38,
                  "end": 46,
                  "focus": 42,
                  "code": "async def publish_inbound(self, msg: InboundMessage) -> None:\n    \"\"\"Publish a message from a channel to the agent.\"\"\"\n    self.admission.check()\n    # This queue is unbounded. Admission and enqueue must not yield apart.\n    self.inbound.put_nowait(msg)\n\nasync def consume_inbound(self) -> InboundMessage:\n    \"\"\"Consume the next inbound message (blocks until available).\"\"\"\n    return await self.inbound.get()"
                }
              ]
            }
          ]
        },
        {
          "title": "调度与投递",
          "items": [
            {
              "name": "等待输入",
              "text": "AgentLoop.run 等待消息，拿到后调用 _dispatch_inbound。这里的一秒超时约束等待队列的时间，模型生成回复可以花更久。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1387,
                  "end": 1397,
                  "focus": 1392,
                  "code": "while self._running:\n    try:\n        # Keep dequeue and admission in this task. wait_for would\n        # dequeue in another task, leaving a false-idle handoff gap.\n        async with asyncio.timeout(1.0):\n            msg = await self.bus.consume_inbound()\n    except asyncio.TimeoutError:\n        # Storage may wait behind a turn that /stop needs to cancel.\n        if self._idle_compact_check_due(time.monotonic()):\n            self.schedule_background(self._check_expired_sessions_if_due())\n        continue"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1411,
                  "end": 1416,
                  "focus": 1413,
                  "code": "with self.bus.admission.activity():\n    try:\n        await self._dispatch_inbound(msg)\n    except SessionExecutionClosedError:\n        break\n    except (SessionOperationQueueFullError, SessionConflictError, ExecutionControlError) as exc:"
                }
              ]
            },
            {
              "name": "会话排队",
              "text": "普通消息到达会话队列时，如果该队列已存在就追加。否则创建 SessionInbox 并启动消费任务。随后 next_turn 选择待处理输入，再交给 _dispatch_one。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1519,
                  "end": 1527,
                  "focus": 1526,
                  "code": "if pending is not None:\n    pending.put_nowait(msg)\n    return\n\nnew_pending = SessionInbox()\nnew_pending.put_nowait(msg)\nself._pending_queues.install(session_key, new_pending)\ntask = asyncio.create_task(self._run_session_queue(session_key, new_pending))\nself._track_active_task(session_key, task)"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1535,
                  "end": 1545,
                  "focus": 1537,
                  "code": "await self._pending_queues.wait_for_controls(session_key)\nwhile self._pending_queues.get(session_key) is pending:\n    item = pending.next_turn()\n    if item is None:\n        break\n    session = self.sessions.state.peek_header(session_key)\n    log_content = session is None or (\n        session.policy.persist and session.policy.log_content\n    )\n    try:\n        await self._dispatch_one(item, pending)"
                }
              ]
            },
            {
              "name": "汇合处理",
              "text": "两条路径在 _process_message 汇合。普通对话依次构建上下文、运行、保存、准备回复。渠道路径还要调用 delivery.complete 来安排投递。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1617,
                  "end": 1626,
                  "focus": 1620,
                  "code": "    session_key,\n    enable_stream=True,\n)\nresponse = await self._process_message(\n    msg,\n    pending_queue=pending,\n    delivery=delivery,\n)\nawait delivery.complete(response, publish_completion=True)\nif response is not None and delivery.after_command_reply:"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1903,
                  "end": 1908,
                  "focus": 1904,
                  "code": "await self._run_turn_stage(ctx, \"build\", self._build_turn)\nawait self._run_turn_stage(ctx, \"run\", self._run_turn)\nawait self._run_turn_stage(ctx, \"save\", self._persist_turn)\nawait self._run_turn_stage(ctx, \"respond\", self._prepare_outbound)\nself._log_turn_completion(ctx)\nreturn ctx.outbound"
                }
              ]
            },
            {
              "name": "发布回复",
              "text": "以带有最终文本的正常回复为例，投递器补充路由信息，再把回复写入 outbound 队列。这个动作与客户端实际显示回复之间仍有传输步骤。",
              "sources": [
                {
                  "path": "nanobot/agent/turn_delivery.py",
                  "start": 385,
                  "end": 392,
                  "focus": 392,
                  "code": "if response.channel != \"websocket\" or stop_reason != \"error\":\n    delivery = DeliveryRequest.from_context(\n        self.input_message.metadata, self.session_key,\n        self.delivery_message.session_generation,\n    )\n    if delivery is not None:\n        response = dataclasses.replace(response, delivery=delivery)\n    await self.bus.publish_outbound(response)"
                },
                {
                  "path": "nanobot/bus/queue.py",
                  "start": 48,
                  "end": 52,
                  "focus": 52,
                  "code": "async def publish_outbound(self, msg: OutboundMessage) -> None:\n    \"\"\"Queue a routed message or event for its channel.\"\"\"\n    if self.outbound_recorder is not None:\n        self.outbound_recorder(msg)\n    await self.outbound.put(msg)"
                }
              ]
            },
            {
              "name": "选择渠道",
              "text": "ChannelManager 按 msg.channel 找到适配器，通过相应检查后安排发送。诊断网页收不到回复时，依次核对渠道、chat_id 和 turn_id，区分路由错误与轮次显示错误。",
              "sources": [
                {
                  "path": "nanobot/channels/manager.py",
                  "start": 968,
                  "end": 976,
                  "focus": 973,
                  "code": "if isinstance(event, StreamDeltaEvent):\n    msg, extra_pending = self._coalesce_stream_deltas(msg)\n    pending.extend(extra_pending)\n    event = msg.event\n\nchannel = self.channels.get(msg.channel)\nif channel:\n    # Duplicate suppression is scoped to a known source message\n    # so repeated content from separate turns is still delivered."
                },
                {
                  "path": "nanobot/channels/manager.py",
                  "start": 980,
                  "end": 987,
                  "focus": 986,
                  "code": "            StreamDeltaEvent | StreamEndEvent | StreamedResponseEvent,\n        )\n    ):\n        if msg.delivery_id is None and self._should_suppress_outbound(msg):\n            logger.info(\"Suppressing duplicate outbound message to {}:{}\", msg.channel, msg.chat_id)\n            continue\n    await self._queue_outbound(channel, msg)\nelse:"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>先预测消息会带哪些标识，再运行两个用例。一个模拟网页消息，另一个模拟普通 WebSocket 消息。测试使用模拟总线，在发布边界检查入站对象，无需连接模型。</p>\n<pre><code class=\"language-bash\">python -m pytest -q nanobot/channels/websocket/tests/test_websocket_channel.py -k 'webui_message_envelope_marks_inbound_metadata or plain_websocket_message_does_not_mark_webui'\n</code></pre>\n<details>\n<summary>同一个用户连续发两次 hello，能靠文本判断它们属于同一轮吗？</summary>\n<p>不能。先用会话键定位聊天，再比较轮次标识。同样的内容可能对应两次独立请求。第 6 步的测试展示了这两个层次。</p>\n</details>\n<details>\n<summary>单次 CLI 正常，WebUI 没有回复，先查什么？</summary>\n<p>先查 WebSocket 入口的权限及发布记录，再查会话队列有没有消费消息。若共享处理逻辑已经生成结果，继续核对出站队列和目标渠道。</p>\n</details>\n"
    },
    "4": {
      "title": "上下文与 Prompt 构建",
      "lead": "假设你在新项目里问「根据之前的讨论写日报」。跟踪一次普通用户输入，分清项目规则、个人偏好、历史消息和本轮请求如何组成模型上下文。",
      "groups": [
        {
          "title": "收集输入",
          "items": [
            {
              "name": "分离新旧",
              "text": "AgentLoop 把历史放进 history，把本轮原文放进 current_message。图片、摘要和运行时信息另有字段。检查模型是否重复看到用户输入时，可以先比对这两份数据。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 778,
                  "end": 785,
                  "focus": 782,
                  "code": "def _build_transcript_input(self, ctx: TurnContext) -> TranscriptInput:\n    assert ctx.session is not None\n    return TranscriptInput(\n        history=ctx.history,\n        current_message=ctx.msg.content,\n        media=ctx.msg.media if ctx.kind is TurnKind.USER else None,\n        session_summary=ctx.pending_summary,\n        runtime_context_blocks=ctx.runtime_context_blocks,"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2253,
                  "end": 2256,
                  "focus": 2255,
                  "code": "if not session.persisted and ctx.commit_session:\n    await self.sessions.state.prepare_input(session)\nctx.transcript_input = self._build_transcript_input(ctx)\n"
                }
              ]
            },
            {
              "name": "绑定环境",
              "text": "partial 提前绑定渠道、项目目录、记忆开关和定时任务能力。运行器收到构建函数和结构化输入后，就能按本次请求的环境组装消息。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1190,
                  "end": 1196,
                  "focus": 1193,
                  "code": "transcript_builder = partial(\n    self.context.build_transcript,\n    channel=request_ctx.channel,\n    workspace=effective_scope.project_path,\n    include_memory=include_memory,\n    has_cron=has_cron,\n)"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1285,
                  "end": 1293,
                  "focus": 1292,
                  "code": "result = await self.runner.run(AgentRunSpec(\n    initial_messages=None,\n    tools=effective_tools,\n    runtime=runtime,\n    max_iterations=self.max_iterations,\n    max_tool_result_chars=self.max_tool_result_chars,\n    transcript_input=transcript_input,\n    transcript_builder=transcript_builder,\n    hook=hook,"
                }
              ]
            },
            {
              "name": "选择路径",
              "text": "当 transcript_input 存在时，运行器要求提供构建器，并拒绝同时传入 initial_messages。构建器进入 build_transcript 后，先准备系统提示词。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 379,
                  "end": 390,
                  "focus": 385,
                  "code": "if transcript_input is not None:\n    if spec.initial_messages is not None:\n        raise ValueError(\"provide either transcript_input or initial_messages, not both\")\n    transcript_builder = spec.transcript_builder\n    if transcript_builder is None:\n        raise ValueError(\"transcript_builder is required with transcript_input\")\n    return ContextCompactionState.from_transcript(\n        transcript_input,\n        transcript_builder,\n        consolidate_history,\n        spec.consolidate_provider_compaction,\n    )"
                },
                {
                  "path": "nanobot/agent/context.py",
                  "start": 279,
                  "end": 288,
                  "focus": 282,
                  "code": "root = workspace or self.workspace\nwith self.skills.snapshot():\n    with system_source_scope():\n        system_prompt = self.build_system_prompt(\n            channel=channel,\n            session_summary=transcript.session_summary,\n            workspace=root,\n            include_memory=include_memory,\n            has_cron=has_cron,\n        )"
                }
              ]
            }
          ]
        },
        {
          "title": "拼装系统提示",
          "items": [
            {
              "name": "写入身份",
              "text": "系统提示从助手身份开始，再依次追加启动文件和工具使用约定。当项目路径与助手工作区不同，还会写入当前项目路径，为相对路径操作提供依据。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 91,
                  "end": 101,
                  "focus": 93,
                  "code": "\"\"\"Build the system prompt from identity, bootstrap files, memory, and skills.\"\"\"\nroot = workspace or self.workspace\nparts = [self._get_identity(channel=channel, workspace=root, include_memory=include_memory)]\n\nbootstrap = self._load_bootstrap_files(root, include_memory=include_memory)\nif bootstrap:\n    parts.append(bootstrap)\n\nparts.append(render_template(\n    \"agent/tool_contract.md\", track_source=True, has_cron=has_cron, include_memory=include_memory,\n))"
                },
                {
                  "path": "nanobot/agent/context.py",
                  "start": 103,
                  "end": 109,
                  "focus": 104,
                  "code": "project_path = root.expanduser().resolve()\nif project_path != self.workspace.expanduser().resolve():\n    parts.append(\n        \"# Current Project\\n\\n\"\n        f\"Working directory: {project_path}\\n\"\n        \"Use it as the default root for project files and relative tool paths.\"\n    )"
                }
              ]
            },
            {
              "name": "选择规则",
              "text": "AGENTS.md 从当前项目读取。启用记忆时，SOUL.md 和 USER.md 来自助手工作区。测试刻意在两个目录放置同名文件，断言能看出项目规则会变化，个人偏好仍随助手保留。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 186,
                  "end": 195,
                  "focus": 188,
                  "code": "def _load_bootstrap_files(self, workspace: Path | None = None, *, include_memory: bool = True) -> str:\n    parts: list[str] = []\n    sources = [(\"AGENTS.md\", workspace or self.workspace)]\n    if include_memory:\n        sources.extend([(\"SOUL.md\", self.workspace), (\"USER.md\", self.workspace)])\n\n    for filename, root in sources:\n        file_path = root / filename\n        if file_path.exists():\n            content = file_path.read_text(encoding=\"utf-8\")"
                },
                {
                  "path": "tests/agent/test_context_builder.py",
                  "start": 121,
                  "end": 128,
                  "focus": 123,
                  "code": "result = ContextBuilder(agent_home).build_system_prompt(workspace=project)\n\nassert \"selected project rules\" in result\nassert \"global project rules\" not in result\nassert \"global soul\" in result\nassert \"global user\" in result\nassert \"project soul collision\" not in result\nassert \"project user collision\" not in result"
                }
              ]
            },
            {
              "name": "注入记忆",
              "text": "启用记忆且内容有效时，系统提示加入常驻记忆。测试中记忆包含一条 Wiki 链接，提示里可见链接，目标页面的具体部署区域没有自动展开。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 111,
                  "end": 117,
                  "focus": 114,
                  "code": "if include_memory:\n    memory = self.memory.read_memory()\n    if memory and not self._is_template_content(memory, \"memory/MEMORY.md\"):\n        parts.append(memory)\n        record_source(self.memory.memory_file, memory)\n    elif self.memory.memory_file.is_file():\n        record_source(self.memory.memory_file, \"\", loaded=False)"
                },
                {
                  "path": "tests/agent/test_context_builder.py",
                  "start": 140,
                  "end": 145,
                  "focus": 145,
                  "code": "prompt = builder.build_system_prompt()\n\nassert \"Always verify corrections.\" in prompt\nassert \"Prefer concise Chinese replies.\" in prompt\nassert \"Deployment details: [Wiki](wiki/index.md).\" in prompt\nassert \"Detailed deployment uses region-west.\" not in prompt"
                }
              ]
            },
            {
              "name": "装载技能",
              "text": "常驻技能会加载正文，其余可用技能可以通过摘要供模型发现。构建摘要时排除已加载和禁用的技能，避免同一项重复占用上下文。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 119,
                  "end": 125,
                  "focus": 123,
                  "code": "excluded_skills = self._excluded_skills(include_memory=include_memory, has_cron=has_cron)\nwith self.skills.snapshot():\n    active_skills = self.skills.get_always_skills(exclude=excluded_skills)\n    if active_skills:\n        active_content = self.skills.load_skills_for_context(active_skills)\n        if active_content:\n            parts.append(f\"# Active Skills\\n\\n{active_content}\")"
                },
                {
                  "path": "nanobot/agent/context.py",
                  "start": 127,
                  "end": 132,
                  "focus": 128,
                  "code": "    skills_summary = self.skills.build_skills_summary(\n        exclude=set(active_skills).union(excluded_skills),\n        workspace=root,\n    )\nif skills_summary:\n    parts.append(render_template(\"agent/skills_section.md\", skills_summary=skills_summary, track_source=True))"
                }
              ]
            }
          ]
        },
        {
          "title": "形成消息列表",
          "items": [
            {
              "name": "附加摘要",
              "text": "有有效的归档摘要时，将其作为系统提示的最后一节，再用分隔符连接各部分。占位符 (nothing) 会被跳过。此处的摘要与下面的历史消息是两种不同输入。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 134,
                  "end": 141,
                  "focus": 136,
                  "code": "if session_summary and session_summary[\"text\"] != \"(nothing)\":\n    parts.append(\n        \"[Archived Context Summary]\\n\\n\"\n        f\"Previous conversation summary (last active {session_summary['last_active']}):\\n\"\n        f\"{session_summary['text']}\"\n    )\n\nreturn \"\\n\\n---\\n\\n\".join(parts)"
                },
                {
                  "path": "tests/agent/test_context_builder.py",
                  "start": 312,
                  "end": 322,
                  "focus": 315,
                  "code": "def test_nothing_summary_builds_the_prompt_without_archived_context(self, tmp_path):\n    builder = _builder(tmp_path)\n    summary = {\"text\": \"(nothing)\", \"last_active\": \"2026-08-19T10:00:00\"}\n    assert builder.build_system_prompt(session_summary=summary) == builder.build_system_prompt()\n\ndef test_sections_separated_by_separator(self, tmp_path):\n    (tmp_path / \"AGENTS.md\").write_text(\"Rules.\", encoding=\"utf-8\")\n    builder = _builder(tmp_path)\n    summary = {\"text\": \"Summary.\", \"last_active\": \"2026-08-19T10:00:00\"}\n    result = builder.build_system_prompt(session_summary=summary)\n    assert \"\\n\\n---\\n\\n\" in result"
                }
              ]
            },
            {
              "name": "排列历史",
              "text": "系统消息排在最前面，然后按顺序展开 history。当前输入为空值 None 时提前返回。存在新输入时，单独构建并追加当前消息，保持本轮边界。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 289,
                  "end": 296,
                  "focus": 291,
                  "code": "messages: list[dict[str, Any]] = [\n    {\"role\": \"system\", \"content\": system_prompt},\n    *transcript.history,\n]\nif transcript.current_message is None:\n    return messages\n\ncurrent = self.build_current_message("
                },
                {
                  "path": "nanobot/agent/context.py",
                  "start": 304,
                  "end": 307,
                  "focus": 306,
                  "code": "if transcript.input_metadata:\n    current[\"_meta\"] = {**current.get(\"_meta\", {}), **transcript.input_metadata}\nmessages.append(current)\nreturn messages"
                }
              ]
            },
            {
              "name": "处理媒体",
              "text": "没有有效图片时，用户内容直接返回文本。存在有效图片时，构建图片内容块，随后追加非空文本。编写自定义模型适配器时要兼容这两种内容形态。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 358,
                  "end": 368,
                  "focus": 366,
                  "code": "for path in image_paths or ():\n    p = Path(path)\n    try:\n        if not p.is_file():\n            continue\n        raw = p.read_bytes()\n    except OSError:\n        continue\n    mime = detect_image_mime(raw) or mimetypes.guess_type(path)[0]\n    if not mime or not mime.startswith(\"image/\"):\n        continue"
                },
                {
                  "path": "nanobot/agent/context.py",
                  "start": 369,
                  "end": 379,
                  "focus": 378,
                  "code": "    b64 = base64.b64encode(raw).decode()\n    media_blocks.append({\n        \"type\": \"image_url\",\n        \"image_url\": {\"url\": f\"data:{mime};base64,{b64}\"},\n    })\n\nif not media_blocks:\n    return text\nif text:\n    media_blocks.append({\"type\": \"text\", \"text\": text})\nreturn media_blocks"
                }
              ]
            },
            {
              "name": "追加上下文",
              "text": "普通用户消息可以带上运行时信息和显式引用的技能。测试确认原始请求排在附加信息前面，来源记录在内部元数据中。到这里，构建出的列表可以交给运行器继续处理。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 334,
                  "end": 344,
                  "focus": 343,
                  "code": "content = self.build_user_content(current_message, image_paths=media)\nblocks: list[RuntimeContextBlock] = []\nif current_role == \"user\":\n    blocks.extend(runtime_context_blocks or ())\n    skill_context = self.build_explicit_skill_context(\n        current_message, include_memory=include_memory, has_cron=has_cron,\n    )\n    if skill_context is not None and skill_context not in blocks:\n        blocks.append(skill_context)\nmerged, runtime_context_meta = append_runtime_context(content, blocks)\ncurrent: dict[str, Any] = {\"role\": current_role, \"content\": merged}"
                },
                {
                  "path": "tests/agent/test_context_builder.py",
                  "start": 428,
                  "end": 435,
                  "focus": 435,
                  "code": "user_msg = str(messages[-1][\"content\"])\n\nassert \"CLI App Attachment: @zoom\" in user_msg\nassert \"tool=run_cli_app\" in user_msg\nassert user_msg.index(\"please use @zoom tonight\") < user_msg.index(\n    \"CLI App Attachment: @zoom\"\n)\nassert messages[-1][\"_meta\"][\"runtime_context\"][\"sources\"] == [\"cli_apps\"]"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>运行上下文构建测试。重点查看 selected_project_supplies_only_agents_file、resident_memory_keeps_navigation_without_loading_wiki_pages 和 explicit_runtime_context_blocks_are_appended，分别核对文件来源、记忆范围和本轮信息顺序。</p>\n<pre><code class=\"language-bash\">python -m pytest -q tests/agent/test_context_builder.py\n</code></pre>\n<details>\n<summary>当前项目有自己的 USER.md，会覆盖助手的偏好吗？</summary>\n<p>依据第 5 步的加载规则，切换项目会改变 AGENTS.md 的读取目录。开启记忆时 USER.md 仍取自助手工作区。关闭记忆时这条加载路径会跳过 USER.md。</p>\n</details>\n<details>\n<summary>历史有一问一答，又收到一条纯文本请求，初次构建得到几条消息？</summary>\n<p>假设只含这两条历史且未进一步压缩，得到四条，顺序为 system、user、assistant、user。归档摘要若存在，会加入 system 内容，消息数量保持不变。</p>\n</details>\n"
    },
    "5": {
      "title": "工具注册与执行机制",
      "lead": "沿着「列出当前目录」追踪 list_dir，先看模型如何知道有这个工具，再看一次请求如何变成文件操作，最后核对结果怎样回到下一轮。",
      "groups": [
        {
          "title": "发现与注册",
          "items": [
            {
              "name": "声明接口",
              "text": "模型用 list_dir 称呼这个工具，Python 实现名叫 ListDirTool。参数约定里 path 必填，recursive 可选，max_entries 至少为 1。试着写出只查询当前目录的最小参数对象。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/filesystem.py",
                  "start": 1092,
                  "end": 1103,
                  "focus": 1100,
                  "code": "@tool_parameters(\n    tool_parameters_schema(\n        path=StringSchema(\"The directory path to list\"),\n        recursive=BooleanSchema(description=\"Recursively list all files (default false)\"),\n        max_entries=IntegerSchema(\n            description=\"Maximum entries to return (default 200)\",\n            minimum=1,\n        ),\n        required=[\"path\"],\n    )\n)\nclass ListDirTool(_FsTool):"
                },
                {
                  "path": "nanobot/agent/tools/filesystem.py",
                  "start": 1114,
                  "end": 1123,
                  "focus": 1116,
                  "code": "@property\ndef name(self) -> str:\n    return \"list_dir\"\n\n@property\ndef description(self) -> str:\n    return (\n        \"List directory contents, skipping common noise directories \"\n        \"(.git, node_modules, __pycache__, etc.).\"\n    )"
                }
              ]
            },
            {
              "name": "筛选工具",
              "text": "加载器先找出可被发现的具体 Tool 子类，再检查当前作用域和启用条件。通过筛选后才调用 create。遇到工具缺失，先检查类是否被发现，再检查启用条件。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/loader.py",
                  "start": 49,
                  "end": 60,
                  "focus": 53,
                  "code": "for attr_name in dir(module):\n    attr = getattr(module, attr_name)\n    if (\n        isinstance(attr, type)\n        and issubclass(attr, Tool)\n        and attr is not Tool\n        and not attr_name.startswith(\"_\")\n        and not getattr(attr, \"__abstractmethods__\", None)\n        and getattr(attr, \"_plugin_discoverable\", True)\n        and id(attr) not in seen\n    ):\n        seen.add(id(attr))"
                },
                {
                  "path": "nanobot/agent/tools/loader.py",
                  "start": 94,
                  "end": 103,
                  "focus": 101,
                  "code": "sources = [(self.discover(), False), (self._discover_plugins().values(), True)]\nfor source, is_plugin_source in sources:\n    for tool_cls in source:\n        cls_label = tool_cls.__name__\n        try:\n            if scope not in getattr(tool_cls, \"_scopes\", {\"core\"}):\n                continue\n            if not tool_cls.enabled(ctx):\n                continue\n            tool = tool_cls.create(ctx)"
                }
              ]
            },
            {
              "name": "按名注册",
              "text": "注册表以名称为键保存实例。注册动作还会清空定义缓存，让后续请求能看到变化。定位一次调用时，先用模型返回的名称查询注册表。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/loader.py",
                  "start": 118,
                  "end": 125,
                  "focus": 121,
                  "code": "            \"Tool name collision: %s from %s overwrites existing\",\n            tool.name, cls_label,\n        )\n    registry.register(tool)\n    registered.append(tool.name)\n    if not is_plugin_source:\n        builtin_names.add(tool.name)\nexcept Exception:"
                },
                {
                  "path": "nanobot/agent/tools/registry.py",
                  "start": 36,
                  "end": 43,
                  "focus": 42,
                  "code": "def __init__(self):\n    self._tools: dict[str, Tool] = {}\n    self._cached_definitions: list[dict[str, Any]] | None = None\n\ndef register(self, tool: Tool) -> None:\n    \"\"\"Register a tool.\"\"\"\n    self._tools[tool.name] = tool\n    self._cached_definitions = None"
                }
              ]
            }
          ]
        },
        {
          "title": "让模型选择",
          "items": [
            {
              "name": "描述能力",
              "text": "to_schema 把名称、说明和参数转换为模型可读的函数定义。这里列出允许传入的内容，实际占用文件系统的操作要等执行阶段才发生。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/base.py",
                  "start": 150,
                  "end": 159,
                  "focus": 157,
                  "code": "def to_schema(self) -> dict[str, Any]:\n    \"\"\"OpenAI function schema.\"\"\"\n    return {\n        \"type\": \"function\",\n        \"function\": {\n            \"name\": self.name,\n            \"description\": self.description,\n            \"parameters\": self.parameters,\n        },\n    }"
                },
                {
                  "path": "nanobot/agent/tools/registry.py",
                  "start": 103,
                  "end": 112,
                  "focus": 104,
                  "code": "if self._cached_definitions is None:\n    definitions = [tool.to_schema() for tool in self._tools.values()]\n    builtins: list[dict[str, Any]] = []\n    mcp_tools: list[dict[str, Any]] = []\n    for schema in definitions:\n        name = self._schema_name(schema)\n        if name.startswith(\"mcp_\"):\n            mcp_tools.append(schema)\n        else:\n            builtins.append(schema)"
                }
              ]
            },
            {
              "name": "发送定义",
              "text": "运行器准备常规模型请求时取得工具定义。注册表分别排序内置工具与 MCP 工具，再按组拼接并缓存。稳定顺序有利于复用相同的提示前缀。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1042,
                  "end": 1049,
                  "focus": 1046,
                  "code": "_raise_if_cancelling()\nmessages, kwargs = await self._prepare_model_request(\n    spec,\n    messages,\n    tools=spec.tools.get_definitions(),\n    request_state=request_state,\n    transcript=transcript,\n)"
                },
                {
                  "path": "nanobot/agent/tools/registry.py",
                  "start": 114,
                  "end": 118,
                  "focus": 116,
                  "code": "    builtins.sort(key=self._schema_name)\n    mcp_tools.sort(key=self._schema_name)\n    self._cached_definitions = builtins + mcp_tools\n\nreturn self._cached_definitions"
                }
              ]
            },
            {
              "name": "读懂请求",
              "text": "第一课的模拟模型返回 call_1、list_dir 和当前目录参数。名称决定调用哪个工具，ID 决定结果属于哪一次请求。对照关联源码，找到运行器传入的 tool_calls。",
              "sources": [
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 226,
                  "end": 231,
                  "focus": 231,
                  "code": "async def chat_stream_with_retry(*, messages, **kwargs):\n    call_count[\"n\"] += 1\n    if call_count[\"n\"] == 1:\n        return LLMResponse(\n            content=\"thinking\",\n            tool_calls=[ToolCallRequest(id=\"call_1\", name=\"list_dir\", arguments={\"path\": \".\"})],"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 642,
                  "end": 653,
                  "focus": 644,
                  "code": "await execute_tool_calls(\n    spec.tools,\n    response.tool_calls,\n    concurrent=spec.concurrent_tools,\n    external_lookup_counts=external_lookup_counts,\n    workspace_violation_counts=workspace_violation_counts,\n    hook=hook,\n    context=context,\n    model_messages=messages_for_model,\n    compacted_tool_results=request_state.compacted_tool_results,\n    on_settled=settle_tool_results,\n)"
                }
              ]
            }
          ]
        },
        {
          "title": "调度与校验",
          "items": [
            {
              "name": "划分批次",
              "text": "开启并发后，连续且声明 concurrency_safe 的工具才可以同批执行。遇到不满足条件的请求，就先结束当前批次，让该请求单独执行。这样后续工作不会越过独占操作。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/execution.py",
                  "start": 323,
                  "end": 333,
                  "focus": 326,
                  "code": "for tool_call in tool_calls:\n    get_tool = cast(Callable[[str], Any] | None, getattr(tools, \"get\", None))\n    tool = get_tool(tool_call.name) if callable(get_tool) else None\n    can_batch = bool(tool and tool.concurrency_safe)\n    if can_batch:\n        current.append(tool_call)\n        continue\n    if current:\n        batches.append(current)\n        current = []\n    batches.append([tool_call])"
                },
                {
                  "path": "nanobot/agent/tools/execution.py",
                  "start": 108,
                  "end": 117,
                  "focus": 117,
                  "code": "try:\n    offset = 0\n    for batch in _partition_tool_batches(tools, tool_calls, concurrent=concurrent):\n        if concurrent and len(batch) > 1:\n            tasks = [\n                asyncio.create_task(execute(offset + index, tool_call))\n                for index, tool_call in enumerate(batch)\n            ]\n            try:\n                await asyncio.gather(*tasks)"
                }
              ]
            },
            {
              "name": "精确找名",
              "text": "prepare_call 按名称查找。关联测试故意请求 readFile，系统只建议 read_file 并返回错误。即使名称相似，也需要模型重新发出正确的请求。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/registry.py",
                  "start": 125,
                  "end": 134,
                  "focus": 126,
                  "code": "\"\"\"Resolve and validate one tool call without changing argument values.\"\"\"\ntool = self.get(name)\nif not tool:\n    suggestion = self._suggest_name(str(name))\n    hint = f\" Did you mean '{suggestion}'? Tool names must match exactly.\" if suggestion else \"\"\n    return None, params, (\n        ToolResult.error(\n            f\"Error: Tool '{name}' not found.{hint} Available: {', '.join(self.tool_names)}\"\n        )\n    )"
                },
                {
                  "path": "tests/tools/test_tool_registry.py",
                  "start": 64,
                  "end": 75,
                  "focus": 70,
                  "code": "def test_prepare_call_rejects_near_miss_tool_name_with_suggestion() -> None:\n    registry = ToolRegistry()\n    registry.register(_FakeTool(\"read_file\"))\n\n    tool, params, error = registry.prepare_call(\"readFile\", {\"path\": \"foo.txt\"})\n\n    assert tool is None\n    assert params == {\"path\": \"foo.txt\"}\n    assert error is not None\n    assert \"Tool 'readFile' not found\" in error\n    assert \"Did you mean 'read_file'?\" in error\n    assert \"must match exactly\" in error"
                }
              ]
            },
            {
              "name": "检查参数",
              "text": "工具根据自己的参数约定检查输入。校验失败时，执行器生成错误反馈，正常调用路径到此中断。例如把 max_entries 设成 0 会违反本课开头的最小值限制。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/registry.py",
                  "start": 151,
                  "end": 157,
                  "focus": 152,
                  "code": "arguments = cast(dict[str, Any], params)\nerrors = tool.validate_params(arguments)\nif errors:\n    return tool, arguments, (\n        ToolResult.error(f\"Error: Invalid parameters for tool '{name}': \" + \"; \".join(errors))\n    )\nreturn tool, arguments, None"
                },
                {
                  "path": "nanobot/agent/tools/execution.py",
                  "start": 161,
                  "end": 172,
                  "focus": 168,
                  "code": "tool, params, prep_error = None, tool_call.arguments, None\nif callable(prepare_call):\n    prepared = prepare_call(tool_call.name, tool_call.arguments)\n    if isinstance(prepared, tuple):\n        prepared_tuple = cast(tuple[object, ...], prepared)\n        if len(prepared_tuple) == 3:\n            tool, params, prep_error = cast(tuple[Any, Any, str | None], prepared_tuple)\nif prep_error:\n    payload = with_tool_error_hint(prep_error)\n    event = {\n        \"name\": tool_call.name,\n        \"status\": \"error\","
                }
              ]
            }
          ]
        },
        {
          "title": "执行与回填",
          "items": [
            {
              "name": "调用实例",
              "text": "准备成功后，执行器将参数按名称展开，等待工具返回。list_dir 通过文件操作接口列出目录，把目录不存在和路径指向普通文件区分为两类错误。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/execution.py",
                  "start": 186,
                  "end": 194,
                  "focus": 190,
                  "code": "await hook.before_execute_tool(context, tool_call, tool, params)\ntry:\n    with file_read_context(tool_call.id, read_results):\n        if tool is not None:\n            result = await tool.execute(**params)\n        else:\n            result = await tools.execute(tool_call.name, params)\nexcept asyncio.CancelledError:\n    raise"
                },
                {
                  "path": "nanobot/agent/tools/filesystem.py",
                  "start": 1134,
                  "end": 1144,
                  "focus": 1138,
                  "code": "if path is None:\n    raise ValueError(\"Unknown path\")\ncap = max_entries or self._DEFAULT_MAX\ntry:\n    listing = self._files.list_directory(\n        path, recursive=recursive, ignored=self._IGNORE_DIRS, limit=cap,\n    )\nexcept FileNotFoundError:\n    return ToolResult.error(f\"Error: Directory not found: {path}\")\nexcept NotADirectoryError:\n    return ToolResult.error(f\"Error: Not a directory: {path}\")"
                }
              ]
            },
            {
              "name": "记录结果",
              "text": "执行器先将结果保存在原请求索引对应的位置，再通知观察者。运行器按调用 ID 对应结果。即使并发任务完成的先后顺序不同，每条结果依然有明确归属。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/execution.py",
                  "start": 102,
                  "end": 106,
                  "focus": 103,
                  "code": "# Notification failure or cancellation must not discard an actual result.\ntool_results[index] = ToolCallResult(tool_call, result, event)\nawait hook.on_tool_execution_event(replace(\n    call_context, tool_results=[result], tool_events=[event],\n))"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 593,
                  "end": 600,
                  "focus": 594,
                  "code": "for tool_call in response.tool_calls:\n    entry = completed_by_id.get(tool_call.id)\n    tool_message: dict[str, Any] = {\n        \"role\": \"tool\",\n        \"tool_call_id\": tool_call.id,\n        \"name\": tool_call.name,\n    }\n    if entry is not None:"
                }
              ]
            },
            {
              "name": "继续对话",
              "text": "回调将工具消息追加到对话，再由 continue 进入下一轮。现在模型可以读取目录查询的结果并组织答案。若回复遗漏文件，先对照工具返回内容和条数上限。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 615,
                  "end": 621,
                  "focus": 615,
                  "code": "    messages.append(tool_message)\n    completed_tool_results.append(tool_message)\ncheckpoint_model_messages = (\n    await self.prepare_prompt(\n        self.context_governor.prepare_messages_for_model, governance_config,\n        messages,\n    )"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 652,
                  "end": 657,
                  "focus": 657,
                  "code": "    on_settled=settle_tool_results,\n)\nempty_content_retries = 0\nlength_recovery_parts.clear()\nawait hook.after_iteration(context)\ncontinue"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>在仓库根目录运行以下测试，观察工具排序、拼写错误和并发批次。先预测 readFile 会不会触发 read_file，再看断言。</p>\n<pre><code class=\"language-bash\">python -m pytest -q tests/tools/test_tool_registry.py tests/agent/test_runner_tool_execution.py -k 'near_miss or batches or get_definitions_orders'\n</code></pre>\n<details>\n<summary>工具类已存在，为什么模型仍可能看不到它？</summary>\n<p>核对发现条件、作用域和 enabled，再确认它进入本轮使用的工具注册表。最后检查该请求是否携带定义，例如第一课中的超限收尾请求会禁用工具。</p>\n</details>\n<details>\n<summary>模型同时请求两次 list_dir，怎样区分不同目录的结果？</summary>\n<p>每次调用携带独立 ID，结果消息用 tool_call_id 关联请求。工具名相同，依然能按 ID 对上各自的结果。</p>\n</details>\n"
    },
    "6": {
      "title": "Session 会话与 Memory 长期记忆",
      "lead": "假设你在会话 A 说「日报请用中文」，会话 B 怎样才能知道这项偏好？跟踪一次普通会话保存，再观察可选的归档与 Dream 整理流程，找出跨会话共享的条件。",
      "groups": [
        {
          "title": "找到会话",
          "items": [
            {
              "name": "确认身份",
              "text": "处理消息时优先采用指定的会话键。单次 CLI 默认使用 cli:direct，因此重新执行命令仍可能延续上次对话。实验时用两个不同的会话键 A 和 B。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1827,
                  "end": 1834,
                  "focus": 1827,
                  "code": "    key = session_key or msg.session_key\nif not self.subagents.accepts_result(msg, key):\n    return None\ncommit_session = session is None or session.policy.persist\nif session is None:\n    session = (await self.sessions.state.read(key)\n               if msg.require_existing_session or msg.session_generation is not None\n               else await self.sessions.state.get(key))"
                },
                {
                  "path": "nanobot/cli/agent.py",
                  "start": 158,
                  "end": 163,
                  "focus": 160,
                  "code": "sync_workspace_templates = _classic_dependency(\"sync_workspace_templates\")\n\nsession_id = session_id or \"cli:direct\"\n\ntry:\n    provider = make_provider(runtime_config)"
                }
              ]
            },
            {
              "name": "只读查询",
              "text": "read 遇到不存在的会话会返回 None，读到已有会话则交出独立副本。只检查身份与元数据时，read_header 会省去消息历史。修改副本还需要显式提交才能持久化。",
              "sources": [
                {
                  "path": "nanobot/session/state.py",
                  "start": 423,
                  "end": 431,
                  "focus": 427,
                  "code": "async def read(self, key: str) -> Session | None:\n    \"\"\"Return a detached view of committed state; edits do not write through.\"\"\"\n    def read() -> Session | None:\n        session = self._load(key)\n        if session is None:\n            return None\n        self._publish(session)\n        return self._draft(session)\n    return await self._execute(key, read, write=False)"
                },
                {
                  "path": "nanobot/session/state.py",
                  "start": 433,
                  "end": 440,
                  "focus": 439,
                  "code": "async def read_header(self, key: str) -> Session | None:\n    \"\"\"Read committed identity and metadata without creating a session.\"\"\"\n    def read() -> Session | None:\n        session = self._load(key, history=False)\n        if session is None:\n            return None\n        return replace(session, messages=[], provider_state=None, _baseline=None)\n    return await self._execute(key, read, write=False)"
                }
              ]
            },
            {
              "name": "按需创建",
              "text": "普通对话调用 get，先读取已有状态。缺失时切到写操作，再次核实会话是否存在，确实缺失才创建并提交。这样首次提问就有独立的会话记录。",
              "sources": [
                {
                  "path": "nanobot/session/state.py",
                  "start": 480,
                  "end": 483,
                  "focus": 483,
                  "code": "async def get() -> Session:\n    session = await self._run_operation(read, write=False)\n    if session is None:\n        session = await self._run_operation(create, write=True)"
                },
                {
                  "path": "nanobot/session/state.py",
                  "start": 464,
                  "end": 473,
                  "focus": 471,
                  "code": "def create() -> Session:\n    def commit() -> tuple[Session, bool]:\n        session = self._load(key, history=history)\n        created = session is None\n        if session is None:\n            with self._cache_lock:\n                self._retired.discard(key)\n            session = Session(key=key)\n            self._commit(session)\n        return session, created"
                }
              ]
            }
          ]
        },
        {
          "title": "保存一轮对话",
          "items": [
            {
              "name": "获取草稿",
              "text": "get 要求加载历史，因此返回可供本轮使用的草稿。只需要控制信息的调用可以用 get_header。区别在于后者没有供模型延续对话的完整消息列表。",
              "sources": [
                {
                  "path": "nanobot/session/state.py",
                  "start": 450,
                  "end": 458,
                  "focus": 454,
                  "code": "async def _get(self, key: str, *, history: bool) -> Session:\n    def view(session: Session) -> Session:\n        if history:\n            self._publish(session)\n            return self._draft(session)\n        header = replace(session, _baseline=None, messages=[], provider_state=None,\n                         metadata=deepcopy(session.metadata))\n        header.last_archived = session.last_archived\n        return header"
                },
                {
                  "path": "nanobot/session/state.py",
                  "start": 442,
                  "end": 448,
                  "focus": 444,
                  "code": "async def get(self, key: str) -> Session:\n    \"\"\"Read an existing conversation; create missing state on the writer.\"\"\"\n    return await self._get(key, history=True)\n\nasync def get_header(self, key: str) -> Session:\n    \"\"\"Read or create a header for controls, without issuing a turn draft.\"\"\"\n    return await self._get(key, history=False)"
                }
              ]
            },
            {
              "name": "提前保存",
              "text": "允许持久化的用户轮次会尝试提前写入输入。模型还未回复时，系统已经可以有一份供恢复使用的记录。看到用户输入已保存，仍要检查本轮是否结束。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2241,
                  "end": 2248,
                  "focus": 2242,
                  "code": "if ctx.kind is TurnKind.USER and ctx.commit_session:\n    ctx.input_persisted_early = await self._persist_user_message_early(\n        ctx.msg,\n        session,\n        runtime_context_blocks=ctx.runtime_context_blocks,\n    )\n    if staged_provider_state and not ctx.input_persisted_early:\n        session.provider_state = stored_state"
                },
                {
                  "path": "nanobot/session/state.py",
                  "start": 672,
                  "end": 675,
                  "focus": 674,
                  "code": "async def prepare_input(self, session: Session) -> None:\n    \"\"\"Commit the prepared input and recovery baseline before external execution.\"\"\"\n    await self._submit_draft(session)\n"
                }
              ]
            },
            {
              "name": "提交结果",
              "text": "允许提交时，finish_turn 清除待处理标识和恢复检查点，再提交组装好的会话。这一步保存 A 的对话。要让 B 获得偏好，还需查看共享工作区中的记忆。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2340,
                  "end": 2346,
                  "focus": 2343,
                  "code": "self._clear_pending_user_turn(session)\nself._clear_runtime_checkpoint(session)\nif ctx.commit_session:\n    await self.sessions.state.finish_turn(session)\nif not ctx.ephemeral:\n    await self.runtime_event_publisher.session_turn_persisted(\n        ctx.msg,"
                },
                {
                  "path": "nanobot/session/state.py",
                  "start": 676,
                  "end": 680,
                  "focus": 680,
                  "code": "async def finish_turn(self, session: Session) -> None:\n    \"\"\"Commit the assembled transcript and clear its recovery checkpoint.\"\"\"\n    session.metadata.pop(_PENDING_KEY, None)\n    session.metadata.pop(_CHECKPOINT_KEY, None)\n    await self._submit_draft(session)"
                }
              ]
            }
          ]
        },
        {
          "title": "从归档到日志",
          "items": [
            {
              "name": "区分文件",
              "text": "MemoryStore 以工作区为根，分别管理 MEMORY.md、历史日志与游标。write_memory 会写入整份长期记忆。不要把每次聊天完成都理解成重写这份文件。",
              "sources": [
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 63,
                  "end": 74,
                  "focus": 67,
                  "code": "def __init__(self, workspace: Path, max_history_entries: int = _DEFAULT_MAX_HISTORY):\n    self.workspace = workspace\n    self.max_history_entries = max_history_entries\n    self.memory_dir = ensure_dir(workspace / \"memory\")\n    self.memory_file = self.memory_dir / \"MEMORY.md\"\n    self.wiki_dir = workspace / MEMORY_WIKI_PATH\n    self.history_file = workspace / MEMORY_JOURNAL_PATH\n    self.legacy_history_file = self.memory_dir / \"HISTORY.md\"\n    self.soul_file = workspace / \"SOUL.md\"\n    self.user_file = workspace / \"USER.md\"\n    self._cursor_file = workspace / MEMORY_CURSOR_PATH\n    self._dream_cursor_file = workspace / DREAM_CURSOR_PATH"
                },
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 218,
                  "end": 223,
                  "focus": 222,
                  "code": "def read_memory(self) -> str:\n    return self.read_file(self.memory_file)\n\ndef write_memory(self, content: str) -> None:\n    self.memory_file.write_text(content, encoding=\"utf-8\")\n"
                }
              ]
            },
            {
              "name": "归档摘要",
              "text": "这里只追踪一次成功生成摘要的归档。允许持久化且摘要不等于占位值时，程序会追加历史。记录包含游标、时间和内容，有会话键时还会记录来源。",
              "sources": [
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 955,
                  "end": 962,
                  "focus": 961,
                  "code": "if not summary:\n    logger.warning(\n        \"Memory archive provider summary was not safe to replay; using raw checkpoint\"\n    )\n    return raw_fallback()\nif persist and summary != \"(nothing)\":\n    self.store.append_history(summary, session_key=session_key)\nreturn summary"
                },
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 295,
                  "end": 304,
                  "focus": 302,
                  "code": "def _append_history_record(self, content: str, *, session_key: str | None = None) -> int:\n    \"\"\"Persist already sanitized, bounded content without rewriting chunk edges.\"\"\"\n    ts = datetime.now().strftime(\"%Y-%m-%d %H:%M\")\n    # Cursor allocation and the append must be atomic: concurrent writers\n    # could otherwise read the same current cursor and emit duplicates.\n    with self._append_lock:\n        cursor = self._next_cursor()\n        record = {\"cursor\": cursor, \"timestamp\": ts, \"content\": content}\n        if session_key:\n            record[\"session_key\"] = session_key"
                }
              ]
            },
            {
              "name": "保持顺序",
              "text": "分配游标和追加记录共用一把锁，避免并发写入分到相同序号。关联测试从空日志依次追加三次，最后的游标为 3。它表示日志位置，和会话键各有用途。",
              "sources": [
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 298,
                  "end": 308,
                  "focus": 301,
                  "code": "# Cursor allocation and the append must be atomic: concurrent writers\n# could otherwise read the same current cursor and emit duplicates.\nwith self._append_lock:\n    cursor = self._next_cursor()\n    record = {\"cursor\": cursor, \"timestamp\": ts, \"content\": content}\n    if session_key:\n        record[\"session_key\"] = session_key\n    with open(self.history_file, \"a\", encoding=\"utf-8\") as f:\n        f.write(json.dumps(record, ensure_ascii=False) + \"\\n\")\n    self._cursor_file.write_text(str(cursor), encoding=\"utf-8\")\nreturn cursor"
                },
                {
                  "path": "tests/agent/test_memory_store.py",
                  "start": 62,
                  "end": 72,
                  "focus": 72,
                  "code": "def test_append_history_includes_session_key_when_provided(self, store):\n    store.append_history(\"event 1\", session_key=\"telegram:chat-1\")\n    content = store.read_file(store.history_file)\n    data = json.loads(content)\n    assert data[\"session_key\"] == \"telegram:chat-1\"\n\ndef test_cursor_persists_across_appends(self, store):\n    store.append_history(\"event 1\")\n    store.append_history(\"event 2\")\n    cursor = store.append_history(\"event 3\")\n    assert cursor == 3"
                }
              ]
            }
          ]
        },
        {
          "title": "整理与复用",
          "items": [
            {
              "name": "选取增量",
              "text": "Dream 先读取上次处理到的位置。若上次是 2，现有有效记录为 1、2、3，本次只处理 3。生成的提示包含待阅读日志的文件路径及行号范围。没有新增记录时返回 None。",
              "sources": [
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 514,
                  "end": 522,
                  "focus": 519,
                  "code": "since_cursor = self.get_last_dream_cursor()\nwith self._append_lock:\n    pending = [\n        (lines, cursor)\n        for lines, _, cursor in self._iter_valid_entries()\n        if cursor > since_cursor\n    ]\nif not pending:\n    return None"
                },
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 524,
                  "end": 531,
                  "focus": 528,
                  "code": "last_cursor = max(cursor for _, cursor in pending)\nhistory_prompt = render_template(\n    \"agent/dream_history.md\", strip=True,\n    path=str(self.history_file.resolve()),\n    start_line=pending[0][0].start, end_line=pending[-1][0].stop - 1,\n    count=len(pending), since_cursor=since_cursor, last_cursor=last_cursor,\n)\nreturn f\"{self._dream_template()}\\n\\n{history_prompt}\", last_cursor"
                }
              ]
            },
            {
              "name": "限定工具",
              "text": "有待处理内容时，Dream 使用专用会话和受限工具。它可以整理工作区记忆、用户资料等指定文件。是否把「日报请用中文」保留下来，取决于本次整理实际写入了什么。",
              "sources": [
                {
                  "path": "nanobot/agent/dream.py",
                  "start": 34,
                  "end": 45,
                  "focus": 42,
                  "code": "history = store.build_dream_prompt()\nif history is not None:\n    result.had_input = True\n    prompt, last_cursor = history\n    response = await loop.process_direct(\n        prompt,\n        session_key=MemoryStore.dream_session_key(),\n        ephemeral=True,\n        tools=store.build_dream_tools(),\n        on_progress=silent,\n        runtime=loop.dream_runtime(),\n    )"
                },
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 559,
                  "end": 570,
                  "focus": 560,
                  "code": "extra_read = [BUILTIN_SKILLS_DIR] if BUILTIN_SKILLS_DIR.exists() else None\neditable_files = [self.memory_file, self.soul_file, self.user_file]\n\ntools.register(ReadFileTool(\n    workspace=workspace,\n    allowed_dir=workspace,\n    extra_read_allowed_dirs=extra_read,\n    file_states=file_states,\n))\ntools.register(EditFileTool(\n    workspace=workspace,\n    allowed_dir=skills_dir,"
                }
              ]
            },
            {
              "name": "推进游标",
              "text": "只有回复元数据中的停止原因等于 completed 才会推进处理游标。若运行超限，尚未确认的记录仍可在后续整理时重新读取。游标推进本身也不能证明某条偏好已经写入。",
              "sources": [
                {
                  "path": "nanobot/agent/dream.py",
                  "start": 46,
                  "end": 51,
                  "focus": 47,
                  "code": "        if MemoryStore.dream_run_completed(response):\n            store.set_last_dream_cursor(last_cursor)\n        else:\n            result.error = MemoryStore.dream_incompletion_reason(response)\nexcept Exception as exc:\n    result.error = str(exc)"
                },
                {
                  "path": "nanobot/agent/memory.py",
                  "start": 592,
                  "end": 599,
                  "focus": 599,
                  "code": "def dream_run_completed(\n    resp: object | None,\n) -> bool:\n    \"\"\"Return True when the Dream agent reached a normal terminal response.\"\"\"\n    metadata = getattr(resp, \"metadata\", None)\n    if not isinstance(metadata, dict):\n        return False\n    return cast(dict[str, Any], metadata).get(\"_stop_reason\") == \"completed\""
                }
              ]
            },
            {
              "name": "注入新会话",
              "text": "当 B 使用同一份记忆、允许引入记忆，且 MEMORY.md 有非模板内容时，构建器才会把它加入提示。如果里面有日报语言偏好，B 就可以看到它，无须读取 A 的整段历史。",
              "sources": [
                {
                  "path": "nanobot/agent/context.py",
                  "start": 111,
                  "end": 117,
                  "focus": 114,
                  "code": "if include_memory:\n    memory = self.memory.read_memory()\n    if memory and not self._is_template_content(memory, \"memory/MEMORY.md\"):\n        parts.append(memory)\n        record_source(self.memory.memory_file, memory)\n    elif self.memory.memory_file.is_file():\n        record_source(self.memory.memory_file, \"\", loaded=False)"
                },
                {
                  "path": "tests/agent/test_memory_store.py",
                  "start": 18,
                  "end": 23,
                  "focus": 23,
                  "code": "def test_read_memory_returns_empty_when_missing(self, store):\n    assert store.read_memory() == \"\"\n\ndef test_write_and_read_memory(self, store):\n    store.write_memory(\"hello\")\n    assert store.read_memory() == \"hello\""
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>运行以下隔离测试，核对新会话创建、记忆读写与 Dream 的处理进度。实验不需要修改日常使用的记忆文件。</p>\n<pre><code class=\"language-bash\">python -m pytest -q tests/session/test_session_async.py tests/agent/test_memory_store.py tests/agent/test_dream_run.py -k 'missing_get or cursor or write_and_read_memory or dream_run'\n</code></pre>\n<details>\n<summary>如何判断 B 知道某个偏好是因为复用了会话，还是共享了长期记忆？</summary>\n<p>先确认 A 和 B 的会话键不同。再检查两者使用的记忆工作区、MEMORY.md 的实际内容和 include_memory。仅凭模型回答相同，无法判断信息来源。</p>\n</details>\n<details>\n<summary>上次 Dream 游标为 2，第三条记录整理时超限，下一次从哪里开始？</summary>\n<p>超限不会把处理游标推进到 3。只要第 3 条记录仍有效且保留在日志中，下次构建待处理范围时仍会选中它。</p>\n</details>\n"
    },
    "7": {
      "title": "Agent 循环、重试与异常处理",
      "lead": "同样是三次模型请求，为什么有时只算一轮，有时需要多轮？用空回复、无效工具名和异常退出三个独立实验，找出每次重试的触发条件和停止边界。",
      "groups": [
        {
          "title": "看懂循环",
          "items": [
            {
              "name": "读轮次预算",
              "text": "iteration 从 −1 开始，进入循环后才加一。普通轮次受 max_iterations 限制，还要检查后续输入和继续执行的条件。关联测试只给一轮预算，先猜它能发几次模型请求。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 478,
                  "end": 489,
                  "focus": 482,
                  "code": "response_input_ids: tuple[str, ...] = ()\niteration = -1\nfollowup_requested = False\nwhile (\n    iteration + 1 < spec.max_iterations\n    or followup_requested\n    or await self._continuation_prompt(spec) is not None\n):\n    iteration += 1\n    # A response boundary already admitted its follow-up request. Do not\n    # reread continuation state for that same decision at loop entry.\n    followup_requested = False"
                },
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 707,
                  "end": 716,
                  "focus": 712,
                  "code": "result = await AgentRunner().run(make_run_spec(\n    provider,\n    initial_messages=[{\"role\": \"user\", \"content\": \"do task\"}],\n    tools=tools,\n    model=\"test-model\",\n    max_iterations=1,\n    max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,\n    hook=hook,\n    events=EventSink(publish),\n))"
                }
              ]
            },
            {
              "name": "找请求边界",
              "text": "在调用适配器前后检查取消状态。测试替换了 chat_stream_with_retry，每次进入这个方法就记一笔。这里统计的是运行器发起的模型请求，无法据此推断真实服务内部的网络重试次数。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1001,
                  "end": 1007,
                  "focus": 1005,
                  "code": "    if spec.hook is not None:\n        await spec.hook.before_model_request()\n    await emit(\"started\")\n    _raise_if_cancelling()\n    response = await spec.runtime.provider.chat_stream_with_retry(**kwargs)\n    _raise_if_cancelling()\nexcept asyncio.CancelledError:"
                },
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 686,
                  "end": 696,
                  "focus": 687,
                  "code": "async def chat_stream_with_retry(*, messages, tools=None, **kwargs):\n    calls.append({\"messages\": messages, \"tools\": tools, **kwargs})\n    attempt = len(calls)\n    return LLMResponse(\n        content=f\"attempt {attempt}\" if attempt < 3 else \"recovered answer\",\n        tool_calls=(\n            [ToolCallRequest(id=f\"bad_{attempt}\", name=\"\", arguments={})]\n            if attempt < 3 else []\n        ),\n        finish_reason=\"tool_calls\" if attempt < 3 else \"stop\",\n        usage=LLMUsage.reported(input_tokens=10 * attempt, output_tokens=attempt),"
                }
              ]
            },
            {
              "name": "区分执行次数",
              "text": "成功执行工具后会清空连续空回复计数并进入下一轮。对照测试发现，三次请求却没有执行任何工具。这提醒我们要分开记录循环轮数、模型请求数和实际工具执行数。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 648,
                  "end": 657,
                  "focus": 657,
                  "code": "    hook=hook,\n    context=context,\n    model_messages=messages_for_model,\n    compacted_tool_results=request_state.compacted_tool_results,\n    on_settled=settle_tool_results,\n)\nempty_content_retries = 0\nlength_recovery_parts.clear()\nawait hook.after_iteration(context)\ncontinue"
                },
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 724,
                  "end": 734,
                  "focus": 731,
                  "code": "assert [item[\"tools\"] for item in calls] == [definitions, definitions, None]\nassert [\"on_content_delta\" in item for item in calls] == [True, True, False]\nassert [item[\"provider_context\"].response_preset for item in calls] == [\"\", \"\", \"\"]\nassert calls[1][\"messages\"][-1][\"content\"].startswith(calls[0][\"messages\"][-1][\"content\"])\nassert \"attempt 1\" in calls[1][\"messages\"][-1][\"content\"]\nassert calls[2][\"messages\"][-1][\"content\"].startswith(calls[1][\"messages\"][-1][\"content\"])\nassert \"attempt 2\" in calls[2][\"messages\"][-1][\"content\"]\ntools.execute.assert_not_awaited()\nassert result.usage is not None\nassert (result.usage.input_tokens, result.usage.output_tokens) == (60, 6)\nassert [(item.input_tokens, item.output_tokens) for item in result.round_usages] == [(60, 6)]"
                }
              ]
            }
          ]
        },
        {
          "title": "空回复如何恢复",
          "items": [
            {
              "name": "筛选空文本",
              "text": "切换到连续两次空回复的实验。运行器先让钩子整理文本，再检查结束原因。只有普通空白回复进入此重试分支，错误、长度截断、拒绝和内容过滤另行处理。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 666,
                  "end": 673,
                  "focus": 669,
                  "code": "clean = hook.finalize_content(context, response.content)\nif (\n    response.finish_reason\n    not in {\"error\", \"length\", \"refusal\", \"content_filter\"}\n    and is_blank_text(clean)\n):\n    empty_content_retries += 1\n    if empty_content_retries < _MAX_EMPTY_RETRIES:"
                },
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 788,
                  "end": 799,
                  "focus": 790,
                  "code": "async def chat_stream_with_retry(*, messages, tools=None, **kwargs):\n    calls.append({\"messages\": messages, \"tools\": tools})\n    if len(calls) <= 2:\n        return LLMResponse(\n            content=None,\n            tool_calls=[],\n            usage=LLMUsage.reported(input_tokens=5, output_tokens=1),\n        )\n    return LLMResponse(\n        content=\"final answer\",\n        tool_calls=[],\n        usage=LLMUsage.reported(input_tokens=3, output_tokens=7),"
                }
              ]
            },
            {
              "name": "第一回重试",
              "text": "第一次空回复让计数变为 1，小于阈值 2。运行器结束当前流和本轮钩子，continue 回到外层循环，再检查轮次预算。阈值 2 包含第一次空回复。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 673,
                  "end": 684,
                  "focus": 684,
                  "code": "if empty_content_retries < _MAX_EMPTY_RETRIES:\n    logger.warning(\n        \"Empty response on turn {} for {} ({}/{}); retrying\",\n        iteration,\n        spec.session_key or \"default\",\n        empty_content_retries,\n        _MAX_EMPTY_RETRIES,\n    )\n    if hook.wants_streaming():\n        await hook.on_stream_end(context, resuming=False)\n    await hook.after_iteration(context)\n    continue"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 98,
                  "end": 101,
                  "focus": 99,
                  "code": "_PERSISTED_MODEL_ERROR_PLACEHOLDER = \"[Assistant reply unavailable due to model error.]\"\n_MAX_EMPTY_RETRIES = 2\n_MAX_LENGTH_RECOVERIES = 3\n_PromptArgs = ParamSpec(\"_PromptArgs\")"
                }
              ]
            },
            {
              "name": "禁用工具收尾",
              "text": "本例预算充足，第二次仍为空，于是追加收尾提示并通过 _request_no_tools 请求现有材料能支持的答案。收尾请求的用量单独计入 round_usages。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 691,
                  "end": 702,
                  "focus": 694,
                  "code": "if hook.wants_streaming():\n    await hook.on_stream_end(context, resuming=False)\nrequest_state.recent_round_usages.append(None)\nresponse = await self._request_finalization_retry(\n    spec,\n    messages_for_model,\n    request_state=request_state,\n    transcript=messages,\n)\nretry_usage = await self._record_request_usage(spec, request_state, response)\nround_usages.append(retry_usage)\nusage = self._merge_usage(usage, retry_usage)"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1315,
                  "end": 1322,
                  "focus": 1317,
                  "code": ") -> LLMResponse:\n    retry_messages = self._finalization_retry_messages(messages)\n    response = await self._request_no_tools(\n        spec,\n        retry_messages,\n        request_state=request_state,\n        transcript=transcript,\n    )"
                }
              ]
            },
            {
              "name": "核对停止条件",
              "text": "普通空回复测试里第三次请求禁用工具，最终得到文本。切到关联测试，模型明确拒绝或触发内容过滤且文本为空，运行器只请求一次，停止原因为 empty_final_response。",
              "sources": [
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 816,
                  "end": 827,
                  "focus": 820,
                  "code": "assert result.final_content == \"final answer\"\nassert len(calls) == 3\nassert calls[0][\"tools\"] is not None\nassert calls[1][\"tools\"] is not None\nassert calls[2][\"tools\"] is None\nassert result.usage is not None\nassert result.usage.input_tokens == 13\nassert result.usage.output_tokens == 9\nassert [(item.input_tokens, item.output_tokens) for item in result.round_usages] == [\n    (5, 1),\n    (5, 1),\n    (3, 7),"
                },
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 854,
                  "end": 862,
                  "focus": 860,
                  "code": "    tools=tools,\n    model=\"test-model\",\n    max_iterations=3,\n    max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,\n))\n\nassert provider.chat_stream_with_retry.await_count == 1\nassert result.final_content == EMPTY_FINAL_RESPONSE_MESSAGE\nassert result.stop_reason == \"empty_final_response\""
                }
              ]
            }
          ]
        },
        {
          "title": "无效工具名",
          "items": [
            {
              "name": "丢弃坏请求",
              "text": "回到第一阶段的单轮实验。工具名为空时，该调用会被剔除，同时清空可能仍含无效调用的候选状态，防止下一轮重放。保留下来的合法调用仍可使用。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1264,
                  "end": 1271,
                  "focus": 1267,
                  "code": "calls = getattr(response, \"tool_calls\", None)\nif not calls:\n    return (0, False, getattr(response, \"finish_reason\", None))\nvalid = [tc for tc in calls if tc.has_valid_name()]\nif len(valid) == len(calls):\n    return (0, False, getattr(response, \"finish_reason\", None))\ndropped = len(calls) - len(valid)\noriginal_finish_reason = getattr(response, \"finish_reason\", None)"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1278,
                  "end": 1285,
                  "focus": 1282,
                  "code": "response.tool_calls = valid\n# The opaque candidate still contains every raw function_call item.\n# Advancing it after dropping even one call would replay an unmatched\n# call without a corresponding tool output on the next request.\nresponse.provider_state = None\nif not valid and original_finish_reason in (\"tool_calls\", \"function_call\"):\n    response.finish_reason = \"stop\"\nreturn (dropped, not valid, original_finish_reason)"
                }
              ]
            },
            {
              "name": "限制纠正次数",
              "text": "所有调用均被剔除、原始结束原因表示请求工具、且此前未纠正时，运行器再调用一次 _request_model。传入 malformed_retry=True 让下一次失败走另一条路径，避免递归重试。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1206,
                  "end": 1215,
                  "focus": 1209,
                  "code": "if (\n    all_dropped\n    and original_finish_reason in (\"tool_calls\", \"function_call\")\n    and not malformed_retry\n):\n    logger.warning(\n        \"Retrying LLM request after all {} malformed tool call(s) were dropped\",\n        dropped,\n    )\n    retry_messages = self._malformed_tool_call_retry_messages("
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1215,
                  "end": 1224,
                  "focus": 1221,
                  "code": "retry_messages = self._malformed_tool_call_retry_messages(\n    messages, response.content,\n)\nretry_response, retry_usage = await self._request_model(\n    spec, retry_messages, hook, context,\n    request_state=request_state,\n    malformed_retry=True,\n    transcript=None,\n)\nreturn retry_response, round_usage + retry_usage"
                }
              ]
            },
            {
              "name": "合并单轮用量",
              "text": "第二次工具名仍为空，第三次请求禁用工具。模拟输入用量 10、20、30 合计 60，输出 1、2、3 合计 6。三次请求都发生在同一轮内部，测试只断言一条合并后的轮次用量。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1233,
                  "end": 1244,
                  "focus": 1236,
                  "code": "fallback_messages = self._malformed_tool_call_retry_messages(\n    messages, response.content,\n)\nfallback_response = await self._request_no_tools(\n    spec,\n    fallback_messages,\n    request_state=request_state,\n)\nfallback_usage = await self._record_request_usage(\n    spec,\n    request_state,\n    fallback_response,"
                },
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 724,
                  "end": 734,
                  "focus": 734,
                  "code": "assert [item[\"tools\"] for item in calls] == [definitions, definitions, None]\nassert [\"on_content_delta\" in item for item in calls] == [True, True, False]\nassert [item[\"provider_context\"].response_preset for item in calls] == [\"\", \"\", \"\"]\nassert calls[1][\"messages\"][-1][\"content\"].startswith(calls[0][\"messages\"][-1][\"content\"])\nassert \"attempt 1\" in calls[1][\"messages\"][-1][\"content\"]\nassert calls[2][\"messages\"][-1][\"content\"].startswith(calls[1][\"messages\"][-1][\"content\"])\nassert \"attempt 2\" in calls[2][\"messages\"][-1][\"content\"]\ntools.execute.assert_not_awaited()\nassert result.usage is not None\nassert (result.usage.input_tokens, result.usage.output_tokens) == (60, 6)\nassert [(item.input_tokens, item.output_tokens) for item in result.round_usages] == [(60, 6)]"
                }
              ]
            }
          ]
        },
        {
          "title": "异常如何退出",
          "items": [
            {
              "name": "模型返回错误",
              "text": "当适配器返回 finish_reason 为 error 的响应，运行器为用户选择错误提示，并在模型消息里写入占位内容。关联测试还核对了特定可恢复情形下保留的服务商状态。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 838,
                  "end": 849,
                  "focus": 845,
                  "code": "if response.finish_reason == \"error\":\n    if LLMProvider.is_arrearage_response(response):\n        final_content = _ARREARAGE_ERROR_MESSAGE\n    else:\n        final_content = clean or spec.error_message or _DEFAULT_ERROR_MESSAGE\n    stop_reason = \"error\"\n    error = final_content\n    self._append_model_error_placeholder(messages)\n    context.final_content = final_content\n    context.error = error\n    context.stop_reason = stop_reason\n    await hook.after_iteration(context)"
                },
                {
                  "path": "tests/agent/test_runner_core.py",
                  "start": 531,
                  "end": 536,
                  "focus": 536,
                  "code": "assert result.stop_reason == \"error\"\nassert result.provider_state is not None\nassert result.provider_state.payload == state.payload\nassert result.provider_state.pending_messages[0] == unsaved_input\nassert result.provider_state.pending_messages[1][\"role\"] == \"assistant\"\nassert \"model error\" in result.provider_state.pending_messages[1][\"content\"]"
                }
              ]
            },
            {
              "name": "抛出异常",
              "text": "如果运行过程中直接抛出 RuntimeError，外层记录异常并调用 on_error，再把原异常向上传递。测试检查 before_run、on_error、on_finally 的顺序，方便定位失败时哪个环节仍能清理资源。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 314,
                  "end": 322,
                  "focus": 322,
                  "code": "    await hook.before_run(context)\n    result = await self._run_core(spec, hook, messages, compaction)\nexcept Exception as exc:\n    context.messages = await self._run_context_snapshot(hook, messages) if has_run_hooks else []\n    context.stop_reason = \"error\"\n    context.error = f\"Error: {type(exc).__name__}: {exc}\"\n    context.exception = exc\n    await hook.on_error(context)\n    raise"
                },
                {
                  "path": "tests/agent/test_runner_hooks.py",
                  "start": 604,
                  "end": 608,
                  "focus": 606,
                  "code": "assert events == [\n    (\"before_run\", [{\"role\": \"user\", \"content\": \"hi\"}]),\n    (\"on_error\", \"error\", \"Error: RuntimeError: provider exploded\", \"RuntimeError\"),\n    (\"on_finally\", \"error\"),\n]"
                }
              ]
            },
            {
              "name": "用户取消",
              "text": "取消请求单独处理。运行器标记 cancelled、清空 error 并重新抛出 CancelledError。测试中的清理钩子仍会执行，普通错误钩子没有收到事件。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 337,
                  "end": 345,
                  "focus": 341,
                  "code": "except asyncio.CancelledError as exc:\n    context.stop_reason = \"cancelled\"\n    context.error = None\n    context.exception = exc\n    raise\nfinally:\n    if has_run_hooks:\n        try:\n            if isinstance(context.exception, asyncio.CancelledError):"
                },
                {
                  "path": "tests/agent/test_runner_hooks.py",
                  "start": 681,
                  "end": 690,
                  "focus": 689,
                  "code": "        model=\"test-model\",\n        max_iterations=1,\n        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,\n        hook=CancellationHook(),\n    ))\n\nassert events == [\n    (\"before_run\", None),\n    (\"on_finally\", \"cancelled\", None, \"CancelledError\"),\n]"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>在仓库根目录运行模拟测试，无需模型密钥。先写下两组实验的请求次数、工具执行次数和用量记录条数，再检查断言。</p>\n<pre><code class=\"language-bash\">python -m pytest -q tests/agent/test_runner_core.py tests/agent/test_runner_hooks.py -k 'malformed_retry_and_no_tools_recovery or retries_empty_final_response_with_summary_prompt or does_not_retry_blank_policy_terminal or preserves_last_completed_provider_state_on_model_error or calls_on_error_and_finally_for_unhandled_exception or does_not_report_cancellation_as_error'\n</code></pre>\n<details>\n<summary>两组实验都请求三次，怎样从用量记录中区分？</summary>\n<p>无效工具名实验在一次模型请求函数的内部完成纠正与收尾，三次用量合并为一条。空回复实验经过外层循环，还单独记录收尾用量，留下三条记录。两组实验都没有实际执行工具。</p>\n</details>\n<details>\n<summary>收到用户取消后，能否把它当作模型错误继续重试？</summary>\n<p>这里的取消会向调用方传播。自研助手应让资源清理完成，同时保留取消语义，避免用户点停后再次触发工作。</p>\n</details>\n"
    },
    "8": {
      "title": "从一次 Git 提交追踪命令回执",
      "lead": "提交 37c2af8ff 修复了延迟回执的顺序和会话归属。跟着 /dream 的两条消息，学习怎样从文件统计、代码差异和回归测试还原一次修复。",
      "groups": [
        {
          "title": "确定提交范围",
          "items": [
            {
              "name": "锁定基线",
              "text": "运行 git show --stat 37c2af8ff，确认改动涉及 16 个文件，新增 263 行、删除 40 行。先找启动后台工作的命令，再看它依赖的新字段 after_reply。把命令确认和后台完成分别记为两件事。",
              "sources": [
                {
                  "path": "nanobot/command/builtin.py",
                  "start": 289,
                  "end": 295,
                  "focus": 294,
                  "code": "    await loop.bus.publish_outbound(command_reply(\n        msg, \"/dream\", *parts,\n        notification_id=f\"command-result:{uuid4().hex}\",\n    ))\n\nctx.after_reply = lambda: loop.schedule_background(_run_dream())\nreturn command_reply(msg, \"/dream\", line(\"dream.started\"))"
                },
                {
                  "path": "nanobot/command/router.py",
                  "start": 71,
                  "end": 76,
                  "focus": 76,
                  "code": "loop: AgentLoop = field(kw_only=True)\nruntime: LLMRuntime | None = None\nis_user_turn: bool = False\nrecord_exchange: bool = True\n# Start deferred work only once the command acknowledgement has been delivered.\nafter_reply: Callable[[], None] | None = None"
                }
              ]
            },
            {
              "name": "对比父提交",
              "text": "与父提交 db9343395 比较，旧实现直接创建任务，新实现只登记回调。定义异步函数、登记函数和真正启动任务是三个时间点。若后台任务非常快，旧实现在确认消息尚未发布时就可能发出完成通知。",
              "sources": [
                {
                  "path": "nanobot/command/builtin.py",
                  "start": 268,
                  "end": 276,
                  "focus": 272,
                  "code": "\nloop = ctx.loop\nmsg = replace(ctx.msg, metadata=dict(ctx.msg.metadata))\n\nasync def _run_dream() -> None:\n    from nanobot.agent.dream import run_dream\n\n    t0 = time.monotonic()\n    result = await run_dream(loop, commit_prefix=\"dream: manual run\")"
                },
                {
                  "path": "nanobot/command/builtin.py",
                  "start": 286,
                  "end": 295,
                  "focus": 294,
                  "code": "    parts = [outcome]\n    if result.commit_sha:\n        parts.append(line(\"dream.commit\", sha=result.commit_sha))\n    await loop.bus.publish_outbound(command_reply(\n        msg, \"/dream\", *parts,\n        notification_id=f\"command-result:{uuid4().hex}\",\n    ))\n\nctx.after_reply = lambda: loop.schedule_background(_run_dream())\nreturn command_reply(msg, \"/dream\", line(\"dream.started\"))"
                }
              ]
            },
            {
              "name": "从测试反推",
              "text": "新增测试把 Dream 替换成立即返回无输入的函数，再让发布过程主动让出一次执行机会。这会放大顺序竞争。参数表中的 queued、inline、direct 提醒我们要逐条追查命令入口。",
              "sources": [
                {
                  "path": "tests/agent/test_loop_save_turn.py",
                  "start": 271,
                  "end": 281,
                  "focus": 272,
                  "code": "@pytest.mark.asyncio\n@pytest.mark.parametrize(\"dispatch\", [\"queued\", \"inline\", \"direct\"])\nasync def test_fast_dream_finishes_after_the_command_acknowledgement(tmp_path, monkeypatch, dispatch):\n    loop = _make_full_loop(tmp_path)\n    msg = InboundMessage(\"websocket\", \"user\", \"chat-1\", \"/dream\")\n\n    async def no_history(*_args, **_kwargs):\n        return DreamResult(had_input=False)\n\n    publish = loop.bus.publish_outbound\n"
                },
                {
                  "path": "tests/agent/test_loop_save_turn.py",
                  "start": 282,
                  "end": 291,
                  "focus": 284,
                  "code": "async def slow_delivery(message):\n    # Exercise the race even when both the command and Dream do no I/O.\n    await asyncio.sleep(0)\n    await publish(message)\n\nasync def next_receipt():\n    while True:\n        message = await loop.bus.consume_outbound()\n        if isinstance(message.event, CommandResultEvent):\n            return message"
                }
              ]
            }
          ]
        },
        {
          "title": "追踪三条路径",
          "items": [
            {
              "name": "交接回调",
              "text": "命令产生回复后，框架把结果放入 ctx.outbound，同时将 after_reply 交给当前轮次的投递对象。查找 after_command_reply 的读取位置，就能知道谁负责触发后台任务。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2113,
                  "end": 2120,
                  "focus": 2119,
                  "code": "if isinstance(result, InboundMessage):\n    ctx.msg = result\n    result = None\n    command_matched = False\nif result is not None:\n    ctx.outbound = result\n    ctx.delivery.after_command_reply = cmd_ctx.after_reply\n    if cmd_ctx.raw.lower() == \"/new\":"
                },
                {
                  "path": "nanobot/agent/turn_delivery.py",
                  "start": 210,
                  "end": 215,
                  "focus": 214,
                  "code": "_stream_open: bool = field(init=False, default=False)\nevents: EventSink = field(init=False)\n_routed_events: EventSink = field(init=False)\ncompleted: bool = field(init=False, default=False)\nafter_command_reply: Callable[[], None] | None = field(init=False, default=None)\n_stop_reason: str | None = field(init=False, default=None)"
                }
              ]
            },
            {
              "name": "队列消息",
              "text": "队列路径先等待 delivery.complete，然后在已有回复和回调时启动任务。测试通过 run_session 进入队列，按顺序从总线取出确认和完成消息。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1622,
                  "end": 1629,
                  "focus": 1625,
                  "code": "    pending_queue=pending,\n    delivery=delivery,\n)\nawait delivery.complete(response, publish_completion=True)\nif response is not None and delivery.after_command_reply:\n    delivery.after_command_reply()\nfor coordinator in self._automation_turn_coordinators:\n    coordinator.complete(msg, response=response)"
                },
                {
                  "path": "tests/agent/test_loop_save_turn.py",
                  "start": 296,
                  "end": 306,
                  "focus": 300,
                  "code": "if dispatch == \"direct\":\n    acknowledgement = await loop.process_direct(\"/dream\")\nelse:\n    if dispatch == \"queued\":\n        await run_session(loop, msg)\n    else:\n        await loop._dispatch_command_inline(msg, msg.content, loop.commands.dispatch)\n    acknowledgement = await asyncio.wait_for(next_receipt(), timeout=2)\ncompletion = await asyncio.wait_for(next_receipt(), timeout=2)\nassert acknowledgement.event.parts[0][\"key\"] == \"dream.started\"\nassert completion.event.parts[0][\"key\"] == \"dream.no_input\""
                }
              ]
            },
            {
              "name": "内联命令",
              "text": "内联路径直接等待 publish_outbound，之后调用 ctx.after_reply。这里能证明的是发布顺序，客户端何时收到消息还取决于传输层。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 913,
                  "end": 920,
                  "focus": 918,
                  "code": "if isinstance(result, CommandExpansion):\n    result = await self._prepare_command_expansion(ctx, result)\nif isinstance(result, InboundMessage):\n    await self._enqueue_session_message(result)\nelif result is not None:\n    await self.bus.publish_outbound(result)\n    if ctx.after_reply:\n        ctx.after_reply()"
                },
                {
                  "path": "tests/agent/test_loop_save_turn.py",
                  "start": 299,
                  "end": 306,
                  "focus": 302,
                  "code": "    if dispatch == \"queued\":\n        await run_session(loop, msg)\n    else:\n        await loop._dispatch_command_inline(msg, msg.content, loop.commands.dispatch)\n    acknowledgement = await asyncio.wait_for(next_receipt(), timeout=2)\ncompletion = await asyncio.wait_for(next_receipt(), timeout=2)\nassert acknowledgement.event.parts[0][\"key\"] == \"dream.started\"\nassert completion.event.parts[0][\"key\"] == \"dream.no_input\""
                }
              ]
            },
            {
              "name": "直接调用",
              "text": "直接路径在 _process_message 返回后调度后台工作，并将确认作为返回值交给调用者。此处没有等客户端确认收件。测试从函数返回值读取 dream.started，再从总线读取 dream.no_input。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2650,
                  "end": 2656,
                  "focus": 2653,
                  "code": "kwargs[\"delivery\"] = delivery\ntry:\n    response = await self._process_message(msg, **kwargs)\n    if response is not None and delivery.after_command_reply:\n        delivery.after_command_reply()\n    return as_text_message(response) if response is not None else None\nfinally:"
                },
                {
                  "path": "tests/agent/test_loop_save_turn.py",
                  "start": 295,
                  "end": 306,
                  "focus": 297,
                  "code": "try:\n    if dispatch == \"direct\":\n        acknowledgement = await loop.process_direct(\"/dream\")\n    else:\n        if dispatch == \"queued\":\n            await run_session(loop, msg)\n        else:\n            await loop._dispatch_command_inline(msg, msg.content, loop.commands.dispatch)\n        acknowledgement = await asyncio.wait_for(next_receipt(), timeout=2)\n    completion = await asyncio.wait_for(next_receipt(), timeout=2)\n    assert acknowledgement.event.parts[0][\"key\"] == \"dream.started\"\n    assert completion.event.parts[0][\"key\"] == \"dream.no_input\""
                }
              ]
            }
          ]
        },
        {
          "title": "检查回执归属",
          "items": [
            {
              "name": "区分两个标识",
              "text": "完成通知带独立 notification_id。WebUI 用它标记新一轮投递，避免沿用已结束命令的序号。chat_id 仍决定面向哪个聊天，历史代次还会约束允许写入的会话版本。",
              "sources": [
                {
                  "path": "nanobot/command/builtin.py",
                  "start": 286,
                  "end": 292,
                  "focus": 291,
                  "code": "parts = [outcome]\nif result.commit_sha:\n    parts.append(line(\"dream.commit\", sha=result.commit_sha))\nawait loop.bus.publish_outbound(command_reply(\n    msg, \"/dream\", *parts,\n    notification_id=f\"command-result:{uuid4().hex}\",\n))"
                },
                {
                  "path": "nanobot/webui/outbound_delivery.py",
                  "start": 509,
                  "end": 516,
                  "focus": 513,
                  "code": "async def _send_message(self, msg: OutboundMessage, progress: ProgressEvent | None) -> None:\n    notification_id = msg.event.notification_id if isinstance(msg.event, SideChannelReplyEvent) else None\n    if notification_id is not None:\n        # A deferred reply can outlive the command's turn_end. It must not reuse that sequence.\n        msg = replace(msg, metadata={**msg.metadata, WEBUI_TURN_METADATA_KEY: notification_id})\n    recipients = self._transport.webui_recipients(ChatAudience(msg.chat_id))\n    body = await self._message_payload(msg, progress)\n    guarded_receipt = notification_id is not None and bool(msg.metadata.get(HISTORY_GENERATION_METADATA_KEY))"
                }
              ]
            },
            {
              "name": "先保存再分发",
              "text": "同时携带通知 ID 和历史代次的回执会检查保存结果。写入时传入 expected_generation，防止旧通知进入重置后的历史。若保存返回失败，代码提前退出，跳过实时分发。",
              "sources": [
                {
                  "path": "nanobot/webui/outbound_delivery.py",
                  "start": 516,
                  "end": 526,
                  "focus": 522,
                  "code": "guarded_receipt = notification_id is not None and bool(msg.metadata.get(HISTORY_GENERATION_METADATA_KEY))\npersisted = await self._persist_turn_transcript_event(\n    msg.chat_id, body, metadata=msg.metadata,\n    phase=\"activity\" if progress else \"answer\", include_source=True,\n    transcript_overrides={\"text\": msg.content}, deferred_receipt=guarded_receipt,\n)\nif guarded_receipt and not persisted:\n    return\nif body[\"text\"] != msg.content:\n    body.pop(\"command_result\", None)  # Do not let raw parts override signed Markdown.\nawait self._fanout(recipients, body, label=\" \")"
                },
                {
                  "path": "nanobot/webui/transcript.py",
                  "start": 400,
                  "end": 408,
                  "focus": 404,
                  "code": "if not facts:\n    return False\ntry:\n    errors = await self.sessions.state.append_history(webui_session_key(chat_id), facts,\n                                                      expected_generation=generation,\n                                                      skip_invalid=len(events) > 1)\n    for error in errors:\n        self._log.warning(\"history append failed for {}: {}\", chat_id, error)\n    valid = valid and not errors"
                }
              ]
            },
            {
              "name": "识别可重试错误",
              "text": "需要持久化的延迟回执启用 raise_storage_errors。数据库忙、队列满等指定异常会继续向上传递，交给渠道层决定重试。会话冲突不会在这里被当成临时存储故障重新抛出。",
              "sources": [
                {
                  "path": "nanobot/webui/outbound_delivery.py",
                  "start": 407,
                  "end": 415,
                  "focus": 414,
                  "code": "if (\n    (metadata or {}).get(WEBUI_RESTART_CONTROL_METADATA_KEY) is True\n    or not self._temporary_chats.should_persist_transcript(chat_id)\n):\n    return True\nif deferred_receipt:\n    # Let channel delivery retry storage failures with the original generation, before fanout.\n    return await self._transcripts.append_many(chat_id, [record], metadata=metadata, raise_storage_errors=True)\npersisted = await self._transcripts.append(chat_id, record, metadata=metadata)"
                },
                {
                  "path": "nanobot/webui/transcript.py",
                  "start": 406,
                  "end": 414,
                  "focus": 410,
                  "code": "    for error in errors:\n        self._log.warning(\"history append failed for {}: {}\", chat_id, error)\n    valid = valid and not errors\nexcept (OSError, ValueError, TypeError, sqlite3.Error, SessionConflictError, SessionOperationQueueFullError) as exc:\n    if raise_storage_errors and isinstance(exc, (OSError, sqlite3.OperationalError, SessionOperationQueueFullError)):\n        raise\n    self._log.warning(\"history append failed for {}: {}\", chat_id, exc)\n    return False\nreturn valid"
                }
              ]
            }
          ]
        },
        {
          "title": "审查回归证据",
          "items": [
            {
              "name": "对照历史代次",
              "text": "同一提交还修改了重启回执。这个独立测试在首次写入时制造故障，其中一种情形同时重置历史。重试仍然携带原代次，重置后订阅者收不到旧回执。下一课再跟踪完整的重启流程。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 95,
                  "end": 103,
                  "focus": 97,
                  "code": "    if len(attempts) == 1:\n        if scenario == \"reset_during_retry\":\n            await fresh.state.reset(key)\n            raise SessionOperationQueueFullError(\"session queue full\")\n        raise sqlite3.OperationalError(\"database is locked\")\n    return await append(key, facts, expected_generation=expected_generation, skip_invalid=skip_invalid)\n\nmonkeypatch.setattr(fresh.state, \"append_history\", busy_once)\nmonkeypatch.setattr(\"nanobot.channels.manager._SEND_RETRY_DELAYS\", (0,))"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 105,
                  "end": 114,
                  "focus": 110,
                  "code": "task = manager._notify_restart_done_if_needed()\nif task is not None:\n    await task\nframes = _sent_ws_payloads(subscriber)\nif scenario in {\"busy\", \"reset_during_retry\"}:\n    assert len(attempts) == 2 and attempts[0] and attempts[1] == attempts[0]\nif scenario not in {\"typed\", \"busy\"}:\n    assert frames == []\n    assert history.read(message.session_key) == []\n    return"
                }
              ]
            },
            {
              "name": "对照消息大小",
              "text": "查看同一文件的其他差异。可选结构化结果要同时满足实时帧与历史记录的限制。当两份内容放不下时，程序从两边移除 command_result，保留原本的文本。",
              "sources": [
                {
                  "path": "nanobot/webui/outbound_delivery.py",
                  "start": 403,
                  "end": 408,
                  "focus": 406,
                  "code": "self._transcripts.prepare_event(chat_id, event, metadata=metadata, phase=phase, include_source=include_source)\nrecord = {**event, **(transcript_overrides or {})}\nif \"command_result\" in event and not await asyncio.to_thread(command_receipt_fits, event, record):\n    del event[\"command_result\"], record[\"command_result\"]\nif (\n    (metadata or {}).get(WEBUI_RESTART_CONTROL_METADATA_KEY) is True"
                },
                {
                  "path": "nanobot/webui/transcript.py",
                  "start": 256,
                  "end": 264,
                  "focus": 258,
                  "code": "def command_receipt_fits(event: dict[str, Any], record: dict[str, Any]) -> bool:\n    \"\"\"Keep optional command facts only if both the live frame and the history record fit.\"\"\"\n    if len(json.dumps(event, ensure_ascii=False).encode(\"utf-8\")) > MAX_HISTORY_FACT_BYTES:\n        return False\n    try:\n        fact_from_record(_record_for_append(record)).encode()\n    except ValueError:\n        return False\n    return True"
                }
              ]
            },
            {
              "name": "验收用户体验",
              "text": "大日志测试用多字节字符构造两种大小。两种情况下，实时消息与回放都应包含完整差异。只有容量允许时才额外断言结构化字段存在。至此可以分别说明这次提交对顺序、归属和显示完整性的影响。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/tests/test_command_receipts.py",
                  "start": 67,
                  "end": 78,
                  "focus": 75,
                  "code": "@pytest.mark.parametrize(\"fits\", [True, False], ids=[\"structured-fits\", \"text-only-fits\"])\nasync def test_large_dream_log_delivers_and_replays_the_full_diff(history, chat, fits):\n    channel, connection = chat\n    ctx = await _command(history, \"/dream-log\")\n    git = ctx.loop.consolidator.store.git\n    commit = CommitInfo(\"abcd1234\", \"dream: edit\", \"2026-04-04 12:00\")\n    git.log.return_value = [commit]\n    # One UTF-8 copy fits in both cases. With two copies only the smaller receipt fits.\n    count = MAX_HISTORY_FACT_BYTES // (8 if fits else 4)\n    diff = \"diff --git a/SOUL.md b/SOUL.md\\n+\" + \"é\" * count + \"\\n\"\n    git.show_commit_diff.return_value = commit, diff\n    reply = await cmd_dream_log(ctx)"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_command_receipts.py",
                  "start": 81,
                  "end": 89,
                  "focus": 85,
                  "code": "live, = _sent_ws_payloads(connection)\nreplay, = history.build(ctx.key)[\"events\"]\nfor event in (live, replay):\n    assert event[\"side_channel\"] is True\n    assert event[\"text\"] == message_text(reply) and diff in event[\"text\"]\n    if fits:\n        assert diff in event[\"command_result\"][\"parts\"][-1][\"text\"]\n    else:\n        assert \"command_result\" not in event"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>在仓库根目录按顺序执行。前两条命令锁定提交范围和最小差异，第三条命令定位回调的定义与调用点，最后运行三个测试组。无需切换分支或配置模型。</p>\n<pre><code class=\"language-bash\">git show --stat 37c2af8ff\ngit diff db9343395 37c2af8ff -- nanobot/command/builtin.py\ngit grep -n -E 'after_reply|after_command_reply' 37c2af8ff -- nanobot/agent nanobot/command\npython -m pytest -q tests/agent/test_loop_save_turn.py nanobot/channels/websocket/tests/test_restart_control.py nanobot/channels/websocket/tests/test_command_receipts.py -k 'fast_dream_finishes_after_the_command_acknowledgement or restart_completion_after_gateway_start or large_dream_log_delivers_and_replays_the_full_diff'\n</code></pre>\n<details>\n<summary>为什么只看命令里改动的一行，无法确认修复覆盖了所有入口？</summary>\n<p>登记回调只能证明启动被推迟。还要找到队列、内联和直接路径的触发位置，确认每条路径都能拿到确认回复并调度后台任务，再用三组参数检查两条回执的顺序。</p>\n</details>\n<details>\n<summary>写一段提交分析，至少应该包含哪些证据？</summary>\n<p>指出父提交直接创建任务可能造成的顺序竞争，列出回调登记和触发点，并引用两条断言。对历史归属另列原代次重试和重置后无消息的测试。不要把一次内存总线测试解释成所有客户端已完成收件。</p>\n</details>\n"
    },
    "9": {
      "title": "Gateway 重启与消息恢复",
      "lead": "在 WebUI 聊天框输入 /restart，连接断开后再连回来，完成通知应该出现在哪里？沿着同一条命令，比较正常重连、设置页操作、存储忙和重置会话四类情况。",
      "groups": [
        {
          "title": "发起重启",
          "items": [
            {
              "name": "区分来源",
              "text": "两个入口发出的文本都是 /restart。设置页使用专门的控制标识，渠道把它记入消息元数据。只看命令文本无法判断是否应该写入聊天历史。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 53,
                  "end": 62,
                  "focus": 57,
                  "code": "recovery = {\"status\": \"awaiting_user\", \"recovery_id\": \"checkpoint\", \"reason\": \"uncertain_tool_state\"}\nsession = sessions.get_or_create(f\"websocket:{chat_id}\")\nsession.metadata[RECOVERY_METADATA_KEY] = recovery\nsessions.save(session)\nturn_id = \"webui-system:restart\" if scenario == \"settings\" else \"typed-restart\"\nawait channel._dispatch_envelope(connection, \"browser\", {\n    \"type\": \"message\", \"chat_id\": chat_id, \"content\": \"/restart\", \"webui\": True, \"turn_id\": turn_id,\n})\nmessage = bus.publish_inbound.await_args.args[0]\nawait channel.send(await _acknowledge_restart(message, monkeypatch))"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 155,
                  "end": 163,
                  "focus": 162,
                  "code": "for chat_id in chat_ids:\n    envelope = {\n        \"type\": \"message\", \"chat_id\": chat_id, \"content\": \"/restart\", \"webui\": True,\n        \"turn_id\": f\"webui-system:restart-{chat_id}\",\n    }\n    await channel._dispatch_envelope(connection, \"browser\", envelope)\n    message = bus.publish_inbound.await_args.args[0]\n    assert message.metadata[WEBUI_RESTART_CONTROL_METADATA_KEY] is True\n    await channel.send(await _acknowledge_restart(message, monkeypatch))"
                }
              ]
            },
            {
              "name": "留下投递地址",
              "text": "命令处理器把渠道、聊天 ID、开始时间和元数据写入环境变量，供下一进程读取。WebSocket 只保留指定字段。其中的历史代号标识这一次会话历史，稍后用来防止旧通知进入重置后的对话。",
              "sources": [
                {
                  "path": "nanobot/command/builtin.py",
                  "start": 97,
                  "end": 104,
                  "focus": 100,
                  "code": "async def cmd_restart(ctx: CommandContext) -> OutboundMessage:\n    \"\"\"Restart the process.\"\"\"\n    msg = ctx.msg\n    set_restart_notice_to_env(\n        channel=msg.channel,\n        chat_id=msg.chat_id,\n        metadata=dict(msg.metadata or {}),\n    )"
                },
                {
                  "path": "nanobot/utils/restart.py",
                  "start": 56,
                  "end": 63,
                  "focus": 62,
                  "code": "os.environ[RESTART_NOTIFY_CHANNEL_ENV] = channel\nos.environ[RESTART_NOTIFY_CHAT_ID_ENV] = chat_id\nos.environ[RESTART_STARTED_AT_ENV] = str(time.time())\npersisted_metadata = dict(metadata or {})\nif channel == \"websocket\":\n    # Keep the admitted history destination, not the command's turn, owner or input context.\n    fields = (\"webui\", \"locale\", HISTORY_GENERATION_METADATA_KEY, WEBUI_RESTART_CONTROL_METADATA_KEY)\n    persisted_metadata = {key: persisted_metadata[key] for key in fields if key in persisted_metadata}"
                }
              ]
            },
            {
              "name": "区分两次回复",
              "text": "处理器安排后台任务后立即返回“正在重启”。后台任务先等待一秒，再按平台和运行模式选择替换或启动进程。用户收到第一条回执，只能确认命令已受理。",
              "sources": [
                {
                  "path": "nanobot/command/builtin.py",
                  "start": 115,
                  "end": 123,
                  "focus": 123,
                  "code": "    if mode == \"spawn\":\n        kwargs: dict[str, Any] = {}\n        if sys.platform == \"win32\":\n            kwargs[\"creationflags\"] = subprocess.CREATE_NEW_PROCESS_GROUP\n        subprocess.Popen(argv, **kwargs)\n    os._exit(0)\n\nasyncio.create_task(_do_restart())\nreturn command_reply(msg, \"/restart\", line(\"restart.started\"))"
                },
                {
                  "path": "nanobot/command/builtin.py",
                  "start": 106,
                  "end": 114,
                  "focus": 107,
                  "code": "async def _do_restart():\n    await asyncio.sleep(1)\n    argv = [sys.executable, \"-m\", \"nanobot\"] + sys.argv[1:]\n    mode = ctx.loop.restart_mode or \"auto\"\n    if mode == \"auto\":\n        mode = \"spawn\" if sys.platform == \"win32\" else \"exec\"\n    if mode == \"exec\":\n        os.execv(sys.executable, argv)\n        return"
                }
              ]
            }
          ]
        },
        {
          "title": "恢复连接",
          "items": [
            {
              "name": "读取一次通知",
              "text": "新进程安排渠道启动后，管理器读取并移除通知变量。重复读取拿不到同一份通知。环境变量只负责这个进程交接，独立启动且未继承变量的实例不会自动补发。",
              "sources": [
                {
                  "path": "nanobot/channels/manager.py",
                  "start": 635,
                  "end": 645,
                  "focus": 642,
                  "code": "        tasks.append(self._start_channel_task(name, channel))\n\n    self._notify_restart_done_if_needed()\n\n    await asyncio.gather(*tasks, return_exceptions=True)\n\ndef _notify_restart_done_if_needed(self) -> asyncio.Task[None] | None:\n    notice = consume_restart_notice_from_env()\n    if not notice:\n        return None\n    self._restart_notice_task = asyncio.create_task(self._send_restart_notice_when_started(notice))"
                },
                {
                  "path": "nanobot/utils/restart.py",
                  "start": 78,
                  "end": 85,
                  "focus": 80,
                  "code": "def consume_restart_notice_from_env() -> RestartNotice | None:\n    \"\"\"Read and clear restart notice env values once for this process.\"\"\"\n    channel = os.environ.pop(RESTART_NOTIFY_CHANNEL_ENV, \"\").strip()\n    chat_id = os.environ.pop(RESTART_NOTIFY_CHAT_ID_ENV, \"\").strip()\n    started_at_raw = os.environ.pop(RESTART_STARTED_AT_ENV, \"\").strip()\n    metadata_raw = os.environ.pop(RESTART_NOTIFY_METADATA_ENV, \"\").strip()\n    if not (channel and chat_id):\n        return None"
                }
              ]
            },
            {
              "name": "等待目标就绪",
              "text": "等待消息入口开放，再查目标渠道。显式 WebUI 聊天重启需要有效历史代号，设置页控制操作会被跳过。符合条件的通知还需等目标渠道运行，超过期限会放弃。",
              "sources": [
                {
                  "path": "nanobot/channels/manager.py",
                  "start": 655,
                  "end": 665,
                  "focus": 662,
                  "code": "await self.bus.admission.wait_until_open()\nloop = asyncio.get_running_loop()\ndeadline = loop.time() + timeout_s\ntarget = self.channels.get(notice.channel)\nif target is None:\n    logger.warning(\"Restart notice target channel is not enabled: {}\", notice.channel)\n    return\nif not notice.should_notify_chat:\n    return\n\nwhile not target.is_running:"
                },
                {
                  "path": "nanobot/utils/restart.py",
                  "start": 29,
                  "end": 36,
                  "focus": 35,
                  "code": "@property\ndef should_notify_chat(self) -> bool:\n    \"\"\"WebSocket reconnects are silent except for explicit restarts in admitted WebUI chats.\"\"\"\n    return self.channel != \"websocket\" or (\n        self.metadata.get(\"webui\") is True\n        and self.metadata.get(WEBUI_RESTART_CONTROL_METADATA_KEY) is not True\n        and bool(self.metadata.get(HISTORY_GENERATION_METADATA_KEY))\n    )"
                }
              ]
            },
            {
              "name": "检查未决状态",
              "text": "另看客户端重连。测试在旧会话中保存“等待用户确认”的状态，换用新会话管理器并重新订阅后，attached 事件仍携带原状态。重启成功并不能证明中断前的工具已完成，不能据此自动重跑。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 70,
                  "end": 78,
                  "focus": 78,
                  "code": "manager = ChannelManager(config, MessageBus(), session_manager=fresh, config_path=tmp_path / \"config.json\")\ntarget = manager.channels[\"websocket\"]\ntarget._running = True\nsubscriber = AsyncMock()\ntry:\n    await target._dispatch_envelope(subscriber, \"browser\", {\"type\": \"attach\", \"chat_id\": chat_id})\n    attached = _sent_ws_payloads(subscriber)[0]\n    assert attached[\"event\"] == \"attached\"\n    assert attached[\"recovery_state\"] == recovery"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 49,
                  "end": 56,
                  "focus": 55,
                  "code": "@pytest.mark.parametrize(\"scenario\", [\"typed\", \"settings\", \"reset\", \"busy\", \"reset_during_retry\"])\nasync def test_restart_completion_after_gateway_start(history, tmp_path, monkeypatch, scenario):\n    sessions, bus, channel, connection = _channel(tmp_path, sessions=history.sessions)\n    chat_id = \"restart-chat\"\n    recovery = {\"status\": \"awaiting_user\", \"recovery_id\": \"checkpoint\", \"reason\": \"uncertain_tool_state\"}\n    session = sessions.get_or_create(f\"websocket:{chat_id}\")\n    session.metadata[RECOVERY_METADATA_KEY] = recovery\n    sessions.save(session)"
                }
              ]
            }
          ]
        },
        {
          "title": "投递与重试",
          "items": [
            {
              "name": "生成完成通知",
              "text": "管理器向原渠道和聊天地址发送新的命令结果，沿用原元数据，另建通知 ID。开始时间可解析时显示耗时，缺少有效时间时仍能报告完成。",
              "sources": [
                {
                  "path": "nanobot/channels/manager.py",
                  "start": 676,
                  "end": 683,
                  "focus": 680,
                  "code": "await self._send_with_retry(\n    target,\n    command_result(\n        notice.channel, notice.chat_id, \"/restart\", restart_completed_line(notice.started_at_raw),\n        metadata=notice.metadata, notification_id=f\"command-result:{uuid4().hex}\",\n    ),\n    deadline=deadline,\n)"
                },
                {
                  "path": "nanobot/utils/restart.py",
                  "start": 39,
                  "end": 45,
                  "focus": 44,
                  "code": "def restart_completed_line(started_at_raw: str) -> CommandLine:\n    \"\"\"Report elapsed time when the requesting process recorded its start time.\"\"\"\n    if started_at_raw:\n        with suppress(ValueError):\n            elapsed_s = max(0.0, time.time() - float(started_at_raw))\n            return line(\"restart.elapsed\", seconds=f\"{elapsed_s:.1f}\")\n    return line(\"restart.complete\")"
                }
              ]
            },
            {
              "name": "先写历史",
              "text": "持久聊天中的延迟回执在分发前先追加历史，并传入原来的 expected_generation。可重试的存储异常向上传递。会话已重置时，历史代号不匹配，不能改用新代号强行写入。",
              "sources": [
                {
                  "path": "nanobot/webui/outbound_delivery.py",
                  "start": 407,
                  "end": 415,
                  "focus": 414,
                  "code": "if (\n    (metadata or {}).get(WEBUI_RESTART_CONTROL_METADATA_KEY) is True\n    or not self._temporary_chats.should_persist_transcript(chat_id)\n):\n    return True\nif deferred_receipt:\n    # Let channel delivery retry storage failures with the original generation, before fanout.\n    return await self._transcripts.append_many(chat_id, [record], metadata=metadata, raise_storage_errors=True)\npersisted = await self._transcripts.append(chat_id, record, metadata=metadata)"
                },
                {
                  "path": "nanobot/webui/transcript.py",
                  "start": 402,
                  "end": 413,
                  "focus": 404,
                  "code": "try:\n    errors = await self.sessions.state.append_history(webui_session_key(chat_id), facts,\n                                                      expected_generation=generation,\n                                                      skip_invalid=len(events) > 1)\n    for error in errors:\n        self._log.warning(\"history append failed for {}: {}\", chat_id, error)\n    valid = valid and not errors\nexcept (OSError, ValueError, TypeError, sqlite3.Error, SessionConflictError, SessionOperationQueueFullError) as exc:\n    if raise_storage_errors and isinstance(exc, (OSError, sqlite3.OperationalError, SessionOperationQueueFullError)):\n        raise\n    self._log.warning(\"history append failed for {}: {}\", chat_id, exc)\n    return False"
                }
              ]
            },
            {
              "name": "应对数据库忙",
              "text": "测试让第一次追加历史遇到数据库锁定。发送逻辑先判断异常能否重试，带截止时间时还要检查剩余时间。这里重试的是结果投递，重启命令本身不再执行。",
              "sources": [
                {
                  "path": "nanobot/channels/manager.py",
                  "start": 1177,
                  "end": 1188,
                  "focus": 1181,
                  "code": "loop = asyncio.get_running_loop()\nexhausted = (\n    attempt >= max_attempts\n    if deadline is None\n    else loop.time() >= deadline\n)\nif exhausted:\n    logger.exception(\n        \"Failed to send to {} after {} attempts\",\n        msg.channel, attempt,\n    )\n    return"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 89,
                  "end": 100,
                  "focus": 99,
                  "code": "if scenario in {\"busy\", \"reset_during_retry\"}:\n    append = fresh.state.append_history\n    attempts = []\n\n    async def busy_once(key, facts, *, expected_generation, skip_invalid):\n        attempts.append(expected_generation)\n        if len(attempts) == 1:\n            if scenario == \"reset_during_retry\":\n                await fresh.state.reset(key)\n                raise SessionOperationQueueFullError(\"session queue full\")\n            raise sqlite3.OperationalError(\"database is locked\")\n        return await append(key, facts, expected_generation=expected_generation, skip_invalid=skip_invalid)"
                }
              ]
            }
          ]
        },
        {
          "title": "核对消息归属",
          "items": [
            {
              "name": "重置期间重试",
              "text": "比较 busy 与 reset_during_retry。两组都尝试两次，且两次使用同一历史代号。后者在重试前重置会话，所以订阅者收不到旧回执，新历史也保持为空。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 105,
                  "end": 114,
                  "focus": 110,
                  "code": "task = manager._notify_restart_done_if_needed()\nif task is not None:\n    await task\nframes = _sent_ws_payloads(subscriber)\nif scenario in {\"busy\", \"reset_during_retry\"}:\n    assert len(attempts) == 2 and attempts[0] and attempts[1] == attempts[0]\nif scenario not in {\"typed\", \"busy\"}:\n    assert frames == []\n    assert history.read(message.session_key) == []\n    return"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 93,
                  "end": 103,
                  "focus": 97,
                  "code": "async def busy_once(key, facts, *, expected_generation, skip_invalid):\n    attempts.append(expected_generation)\n    if len(attempts) == 1:\n        if scenario == \"reset_during_retry\":\n            await fresh.state.reset(key)\n            raise SessionOperationQueueFullError(\"session queue full\")\n        raise sqlite3.OperationalError(\"database is locked\")\n    return await append(key, facts, expected_generation=expected_generation, skip_invalid=skip_invalid)\n\nmonkeypatch.setattr(fresh.state, \"append_history\", busy_once)\nmonkeypatch.setattr(\"nanobot.channels.manager._SEND_RETRY_DELAYS\", (0,))"
                }
              ]
            },
            {
              "name": "对照实时与回放",
              "text": "正常路径中，完成通知是单独的消息事件，拥有新的轮次 ID。重放历史应先出现受理回执，再出现完成通知。后者的轮次、顺序、文本及命令结果必须和实时推送一致。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 115,
                  "end": 122,
                  "focus": 118,
                  "code": "completed, = frames\nassert completed[\"event\"] == \"message\"  # Not a recovery transition or turn_end.\nassert completed[\"side_channel\"] is True\nassert completed[\"turn_id\"] != turn_id\nassert completed[\"command_result\"][\"command\"] == \"/restart\"\npart, = completed[\"command_result\"][\"parts\"]\nassert part[\"key\"] == \"restart.elapsed\"\nassert completed[\"text\"] == f\"Restart completed in {part['values']['seconds']}s.\""
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 123,
                  "end": 128,
                  "focus": 128,
                  "code": "replay = [e for e in history.build(message.session_key)[\"events\"] if e[\"event\"] == \"message\"]\nack, result = replay\nassert ack[\"turn_id\"] == turn_id\nassert ack[\"command_result\"][\"parts\"][0][\"key\"] == \"restart.started\"\nfor key in (\"turn_id\", \"turn_seq\", \"text\", \"side_channel\", \"command_result\"):\n    assert result[key] == completed[key]"
                }
              ]
            },
            {
              "name": "验证设置页",
              "text": "设置页可以看到临时的重启提示，但原聊天记录和会话列表保持不变。关联代码拦截了后台任务，测试只模拟进程交接，运行它不会真正重启当前网关。",
              "sources": [
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 168,
                  "end": 176,
                  "focus": 174,
                  "code": "frames = _sent_ws_payloads(connection)\nassert not any(frame[\"event\"] == \"user_message\" for frame in frames)\nreplies = [frame for frame in frames if frame[\"event\"] == \"message\"]\nassert len(replies) == len(chat_ids)\nassert all(frame[\"text\"] == \"Restarting...\" and frame[\"turn_id\"].startswith(\"webui-system:\") for frame in replies)\nassert {p: p.read_bytes() for p in tmp_path.rglob(\"*.jsonl\")} == before_files\nassert history.read(key) == before_transcript\nfresh = SessionManager(sessions.workspace)\nassert list_webui_sessions(fresh) == before_rows"
                },
                {
                  "path": "nanobot/channels/websocket/tests/test_restart_control.py",
                  "start": 41,
                  "end": 46,
                  "focus": 43,
                  "code": "async def _acknowledge_restart(message, monkeypatch):\n    with monkeypatch.context() as patch:\n        patch.setattr(\"nanobot.command.builtin.asyncio\", SimpleNamespace(create_task=lambda coro: coro.close()))\n        return await cmd_restart(CommandContext(\n            msg=message, session=None, key=message.session_key, raw=message.content, loop=MagicMock(),\n        ))"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>在仓库根目录激活开发环境，执行以下命令。先预测五个参数化场景各自的结果，再用详细输出确认分支。</p>\n<pre><code class=\"language-bash\">python -m pytest -v nanobot/channels/websocket/tests/test_restart_control.py -k &quot;restart_completion_after_gateway_start or settings_restart_does_not_create_or_change_chat_history&quot;\n</code></pre>\n<p>基线预期 9 项通过。给五个场景分别记下是否收到完成消息、是否写入重放历史以及是否发生重试。另四项覆盖不同的设置页历史初始条件。</p>\n<details>\n<summary>自测一 · 哪两个场景能看到完成通知？</summary>\n<p>typed 和 busy。前者正常送达，后者在短暂的数据库锁定解除后送达。settings 只需要临时控制提示，reset 和 reset_during_retry 都已切换到新的会话历史。</p>\n</details>\n<details>\n<summary>自测二 · 如果实现改为重试前重新读取最新历史代号，会破坏什么？</summary>\n<p>旧通知可能写入新对话。reset_during_retry 场景要求两次尝试使用相同的历史代号，并断言当前订阅连接与新历史均没有旧回执。</p>\n</details>\n"
    },
    "10": {
      "title": "从一条消息到可验证的读文件助手",
      "lead": "用一个临时文件把消息、上下文、模型、工具和会话串起来。用户说“读一下笔记”，模型请求两次，上下文提供器只调用一次。最后亲手验证第二次模型请求是否真的拿到了文件内容。",
      "groups": [
        {
          "title": "准备实验",
          "items": [
            {
              "name": "创建工作区",
              "text": "测试把 hello 写入临时目录的 note.txt，并让 AgentLoop 使用这个目录。模型由模拟对象扮演，读文件工具仍会访问真实的临时文件。整个实验无需模型密钥。",
              "sources": [
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 276,
                  "end": 282,
                  "focus": 276,
                  "code": "(tmp_path / \"note.txt\").write_text(\"hello\", encoding=\"utf-8\")\nprovider = MagicMock()\nprovider.get_default_model.return_value = \"test-model\"\nprovider.generation = GenerationSettings()\nprovider.chat_stream_with_retry = AsyncMock(side_effect=[\n    LLMResponse(\n        content=\"reading\","
                },
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 289,
                  "end": 298,
                  "focus": 292,
                  "code": "    ),\n    LLMResponse(content=\"done\", usage=None),\n])\nloop = AgentLoop(bus=MessageBus(), provider=provider, workspace=tmp_path, model=\"test-model\")\nprovider_calls = 0\n\nasync def provide_context(_request):\n    nonlocal provider_calls\n    provider_calls += 1\n    return RuntimeContextBlock(source=\"test\", content=\"frozen context\")"
                }
              ]
            },
            {
              "name": "规定模型行为",
              "text": "模拟模型第一次提出 read_file 请求，调用 ID 为 call_read，第二次直接回答 done。即使工具执行失败，预设答案也可能照常出现。验收时要看模型实际收到了什么。",
              "sources": [
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 280,
                  "end": 291,
                  "focus": 285,
                  "code": "provider.chat_stream_with_retry = AsyncMock(side_effect=[\n    LLMResponse(\n        content=\"reading\",\n        tool_calls=[ToolCallRequest(\n            id=\"call_read\",\n            name=\"read_file\",\n            arguments={\"path\": \"note.txt\"},\n        )],\n        usage=None,\n    ),\n    LLMResponse(content=\"done\", usage=None),\n])"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 1001,
                  "end": 1006,
                  "focus": 1005,
                  "code": "if spec.hook is not None:\n    await spec.hook.before_model_request()\nawait emit(\"started\")\n_raise_if_cancelling()\nresponse = await spec.runtime.provider.chat_stream_with_retry(**kwargs)\n_raise_if_cancelling()"
                }
              ]
            },
            {
              "name": "送入用户消息",
              "text": "测试直接调用 _process_message，将渠道、发送者、会话地址和用户文本装进 InboundMessage。这里跳过终端解析和队列调度，可以独立验证进入主循环后的行为。",
              "sources": [
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 300,
                  "end": 307,
                  "focus": 302,
                  "code": "loop.register_runtime_context_provider(provide_context)\n\nawait loop._process_message(InboundMessage(\n    channel=\"cli\",\n    sender_id=\"user\",\n    chat_id=\"direct\",\n    content=\"read the note\",\n))"
                },
                {
                  "path": "nanobot/bus/events.py",
                  "start": 28,
                  "end": 37,
                  "focus": 34,
                  "code": "class InboundMessage:\n    \"\"\"Message received from a chat channel.\"\"\"\n\n    channel: str\n    sender_id: str\n    chat_id: str\n    content: str\n    timestamp: datetime = field(default_factory=datetime.now)\n    media: list[str] = field(default_factory=list)  # Media paths or URLs\n    metadata: dict[str, Any] = field(default_factory=dict)"
                }
              ]
            }
          ]
        },
        {
          "title": "准备对话",
          "items": [
            {
              "name": "取得会话",
              "text": "主循环按会话键取得状态，再按顺序恢复、压缩、检查命令。普通用户消息继续构建输入、运行、保存和组装回复。先记住这些阶段，再观察哪些工作在多次模型请求之间复用。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1827,
                  "end": 1834,
                  "focus": 1834,
                  "code": "    key = session_key or msg.session_key\nif not self.subagents.accepts_result(msg, key):\n    return None\ncommit_session = session is None or session.policy.persist\nif session is None:\n    session = (await self.sessions.state.read(key)\n               if msg.require_existing_session or msg.session_generation is not None\n               else await self.sessions.state.get(key))"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1898,
                  "end": 1908,
                  "focus": 1903,
                  "code": "await self._run_turn_stage(ctx, \"restore\", self._restore_turn)\nawait self._run_turn_stage(ctx, \"compact\", self._compact_session)\nif await self._run_turn_stage(ctx, \"command\", self._dispatch_command):\n    self._log_turn_completion(ctx, outcome=\"command\")\n    return ctx.outbound\nawait self._run_turn_stage(ctx, \"build\", self._build_turn)\nawait self._run_turn_stage(ctx, \"run\", self._run_turn)\nawait self._run_turn_stage(ctx, \"save\", self._persist_turn)\nawait self._run_turn_stage(ctx, \"respond\", self._prepare_outbound)\nself._log_turn_completion(ctx)\nreturn ctx.outbound"
                }
              ]
            },
            {
              "name": "采集运行信息",
              "text": "用户轮次在构建阶段解析运行时上下文。实验注册的 provide_context 每次调用都会使计数器加一，并返回 frozen context。模型请求次数和这个计数器反映两种不同的工作。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2188,
                  "end": 2193,
                  "focus": 2192,
                  "code": "await ctx.delivery.runtime_admitted(runtime)\n\nctx.request_context = await self._request_context_for_turn(ctx)\nif ctx.kind is TurnKind.USER:\n    ctx.runtime_context_blocks = await self._resolve_runtime_context_for_turn(ctx)\nstaged_provider_state = False"
                },
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 293,
                  "end": 300,
                  "focus": 297,
                  "code": "provider_calls = 0\n\nasync def provide_context(_request):\n    nonlocal provider_calls\n    provider_calls += 1\n    return RuntimeContextBlock(source=\"test\", content=\"frozen context\")\n\nloop.register_runtime_context_provider(provide_context)"
                }
              ]
            },
            {
              "name": "拼装输入",
              "text": "TranscriptInput 把历史记录、本轮消息和上下文块分开保存。构建用户消息时再合并文本和上下文。这个设计让后续模型迭代能够沿用同一次采集的内容。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 778,
                  "end": 785,
                  "focus": 785,
                  "code": "def _build_transcript_input(self, ctx: TurnContext) -> TranscriptInput:\n    assert ctx.session is not None\n    return TranscriptInput(\n        history=ctx.history,\n        current_message=ctx.msg.content,\n        media=ctx.msg.media if ctx.kind is TurnKind.USER else None,\n        session_summary=ctx.pending_summary,\n        runtime_context_blocks=ctx.runtime_context_blocks,"
                },
                {
                  "path": "nanobot/agent/context.py",
                  "start": 334,
                  "end": 344,
                  "focus": 343,
                  "code": "content = self.build_user_content(current_message, image_paths=media)\nblocks: list[RuntimeContextBlock] = []\nif current_role == \"user\":\n    blocks.extend(runtime_context_blocks or ())\n    skill_context = self.build_explicit_skill_context(\n        current_message, include_memory=include_memory, has_cron=has_cron,\n    )\n    if skill_context is not None and skill_context not in blocks:\n        blocks.append(skill_context)\nmerged, runtime_context_meta = append_runtime_context(content, blocks)\ncurrent: dict[str, Any] = {\"role\": current_role, \"content\": merged}"
                }
              ]
            },
            {
              "name": "交给运行器",
              "text": "AgentLoop 把结构化输入、工具和迭代上限装进执行参数。AgentRunner 用构建器准备消息。第一课直接提供初始消息的单元测试跳过了这段组装过程，本次集成测试覆盖了它。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 1285,
                  "end": 1293,
                  "focus": 1291,
                  "code": "result = await self.runner.run(AgentRunSpec(\n    initial_messages=None,\n    tools=effective_tools,\n    runtime=runtime,\n    max_iterations=self.max_iterations,\n    max_tool_result_chars=self.max_tool_result_chars,\n    transcript_input=transcript_input,\n    transcript_builder=transcript_builder,\n    hook=hook,"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 379,
                  "end": 390,
                  "focus": 385,
                  "code": "if transcript_input is not None:\n    if spec.initial_messages is not None:\n        raise ValueError(\"provide either transcript_input or initial_messages, not both\")\n    transcript_builder = spec.transcript_builder\n    if transcript_builder is None:\n        raise ValueError(\"transcript_builder is required with transcript_input\")\n    return ContextCompactionState.from_transcript(\n        transcript_input,\n        transcript_builder,\n        consolidate_history,\n        spec.consolidate_provider_compaction,\n    )"
                }
              ]
            }
          ]
        },
        {
          "title": "读文件并返回结果",
          "items": [
            {
              "name": "分派工具",
              "text": "运行器从模型响应中取出工具请求，交给执行器。执行器拿到具体工具后调用 execute。对照本例的参数，检查传入的是工作区内的 note.txt。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 642,
                  "end": 653,
                  "focus": 642,
                  "code": "await execute_tool_calls(\n    spec.tools,\n    response.tool_calls,\n    concurrent=spec.concurrent_tools,\n    external_lookup_counts=external_lookup_counts,\n    workspace_violation_counts=workspace_violation_counts,\n    hook=hook,\n    context=context,\n    model_messages=messages_for_model,\n    compacted_tool_results=request_state.compacted_tool_results,\n    on_settled=settle_tool_results,\n)"
                },
                {
                  "path": "nanobot/agent/tools/execution.py",
                  "start": 186,
                  "end": 193,
                  "focus": 190,
                  "code": "await hook.before_execute_tool(context, tool_call, tool, params)\ntry:\n    with file_read_context(tool_call.id, read_results):\n        if tool is not None:\n            result = await tool.execute(**params)\n        else:\n            result = await tools.execute(tool_call.name, params)\nexcept asyncio.CancelledError:"
                }
              ]
            },
            {
              "name": "读取内容",
              "text": "read_file 通过工作区文件服务读取给定路径。若文件不存在，工具会返回错误。实验中写入和读取的文件名必须一致，稍后可以故意改动其中一处来验证断言是否有效。",
              "sources": [
                {
                  "path": "nanobot/agent/tools/filesystem.py",
                  "start": 285,
                  "end": 294,
                  "focus": 289,
                  "code": "if not path:\n    return ToolResult.error(\"Error reading file: Unknown path\")\n\ntry:\n    source = self._files.read_file(path)\nexcept FileNotFoundError:\n    return ToolResult.error(f\"Error: File not found: {path}\")\nfp = source.path\nif source.size > self._MAX_FILE_SIZE_BYTES:\n    return self._file_too_large(source.size)"
                },
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 281,
                  "end": 288,
                  "focus": 286,
                  "code": "LLMResponse(\n    content=\"reading\",\n    tool_calls=[ToolCallRequest(\n        id=\"call_read\",\n        name=\"read_file\",\n        arguments={\"path\": \"note.txt\"},\n    )],\n    usage=None,"
                }
              ]
            },
            {
              "name": "配对与回填",
              "text": "结果按调用 ID 配对，随后以工具消息追加到对话里。第二次请求应能找到 role 为 tool、tool_call_id 为 call_read 的那条消息。按这两个字段定位，可以避免误把用户文本中的 hello 当成工具结果。",
              "sources": [
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 590,
                  "end": 599,
                  "focus": 597,
                  "code": "completed_by_id = {entry.tool_call.id: entry for entry in completed}\ninterrupted = len(completed) != len(response.tool_calls)\ncompleted_tool_results: list[dict[str, Any]] = []\nfor tool_call in response.tool_calls:\n    entry = completed_by_id.get(tool_call.id)\n    tool_message: dict[str, Any] = {\n        \"role\": \"tool\",\n        \"tool_call_id\": tool_call.id,\n        \"name\": tool_call.name,\n    }"
                },
                {
                  "path": "nanobot/agent/runner.py",
                  "start": 615,
                  "end": 622,
                  "focus": 615,
                  "code": "    messages.append(tool_message)\n    completed_tool_results.append(tool_message)\ncheckpoint_model_messages = (\n    await self.prepare_prompt(\n        self.context_governor.prepare_messages_for_model, governance_config,\n        messages,\n    )\n    if response.provider_state is not None and not interrupted"
                }
              ]
            }
          ]
        },
        {
          "title": "保存与验收",
          "items": [
            {
              "name": "整理本轮输出",
              "text": "主循环分别保留给用户的最终文本和完整消息列表。保存逻辑使用消息列表，并接收输入是否已提前保存的标志。仅检查 done 这一句，无法判断中间工具是否成功。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2280,
                  "end": 2285,
                  "focus": 2282,
                  "code": "    )\nctx.final_content = result.final_content\nctx.all_messages = result.messages\nctx.summary_checkpoint = result.summary_checkpoint\nctx.provider_compaction_applied = result.provider_compaction_applied\nctx.stop_reason = result.stop_reason"
                },
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2325,
                  "end": 2331,
                  "focus": 2326,
                  "code": "await shield_and_drain(asyncio.to_thread(\n    self._save_turn, session, ctx.all_messages, ctx.save_skip,\n    turn_latency_ms=ctx.turn_latency_ms,\n    summary_checkpoint=None if ctx.ephemeral else ctx.summary_checkpoint,\n    input_persisted_early=ctx.input_persisted_early,\n    store_images=ctx.commit_session,\n))"
                }
              ]
            },
            {
              "name": "核对消息视图",
              "text": "出站回复由最终文本和投递信息组装。另一个 WebUI 引用测试说明，模型输入和内部会话记录可以包含引用片段，公开历史只展示用户原问题。三种视图要分别验收。",
              "sources": [
                {
                  "path": "nanobot/agent/loop.py",
                  "start": 2368,
                  "end": 2374,
                  "focus": 2370,
                  "code": "ctx.outbound = self._assemble_outbound(\n    ctx.delivery.delivery_message,\n    cast(str, ctx.final_content),\n    ctx.stop_reason,\n    ctx.streamed_content,\n    turn_latency_ms=ctx.turn_latency_ms,\n)"
                },
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 262,
                  "end": 267,
                  "focus": 267,
                  "code": "request = provider.chat_stream_with_retry.await_args.kwargs[\"messages\"]\nassert \"What does this mean?\" in str(request)\nassert \"the selected answer excerpt\" in str(request)\nsession = await loop.sessions.state.get(session.key)\nassert \"the selected answer excerpt\" in str(session.messages[0][\"content\"])\nassert public_history_message(session.messages[0])[\"content\"] == \"What does this mean?\""
                }
              ]
            },
            {
              "name": "设计验收断言",
              "text": "已有断言验证两次模型请求、一次上下文采集，以及两次请求都包含 frozen context。再加一条针对第二次请求中工具消息的检查，才能验证文件内容是否真的返回给模型。",
              "sources": [
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 309,
                  "end": 312,
                  "focus": 310,
                  "code": "assert provider.chat_stream_with_retry.await_count == 2\nassert provider_calls == 1\nfor call in provider.chat_stream_with_retry.await_args_list:\n    assert \"frozen context\" in str(call.kwargs[\"messages\"])"
                },
                {
                  "path": "tests/agent/test_loop_runner_integration.py",
                  "start": 280,
                  "end": 291,
                  "focus": 290,
                  "code": "provider.chat_stream_with_retry = AsyncMock(side_effect=[\n    LLMResponse(\n        content=\"reading\",\n        tool_calls=[ToolCallRequest(\n            id=\"call_read\",\n            name=\"read_file\",\n            arguments={\"path\": \"note.txt\"},\n        )],\n        usage=None,\n    ),\n    LLMResponse(content=\"done\", usage=None),\n])"
                }
              ]
            }
          ]
        }
      ],
      "practice": "<h2>动手验证</h2>\n<p>先在仓库根目录的开发环境中运行两个已有集成测试，基线应有 2 项通过。</p>\n<pre><code class=\"language-bash\">python -m pytest -q tests/agent/test_loop_runner_integration.py -k &quot;runtime_context_provider_runs_once_across_tool_iterations or webui_quote_reaches_model_without_leaking_into_public_history&quot;\n</code></pre>\n<p><strong>阶段实战</strong>　在同一个测试文件中复制 test_runtime_context_provider_runs_once_across_tool_iterations，连同上方的异步测试装饰器一起复制。把副本改名为 test_note_roundtrip，在函数末尾追加以下代码，保持四个空格的函数内缩进。</p>\n<pre><code class=\"language-python\">    second = provider.chat_stream_with_retry.await_args_list[1].kwargs[&quot;messages&quot;]\n    results = [\n        msg for msg in second\n        if msg.get(&quot;role&quot;) == &quot;tool&quot; and msg.get(&quot;tool_call_id&quot;) == &quot;call_read&quot;\n    ]\n    assert len(results) == 1\n    assert &quot;hello&quot; in str(results[0][&quot;content&quot;])\n</code></pre>\n<pre><code class=\"language-bash\">python -m pytest -q tests/agent/test_loop_runner_integration.py::test_note_roundtrip\n</code></pre>\n<p><strong>验收标准</strong>　正常输入时新测试通过。仅将副本中模型请求的路径改为 missing.txt，再运行时应在内容断言处失败。恢复路径后测试重新通过。记录三次结果，画出从 InboundMessage 到工具结果再回到模型的时序图，标明 call_read 出现的位置。</p>\n<details>\n<summary>自测一 · 为什么不能直接判断最终回复中是否含有 hello？</summary>\n<p>模拟模型第二次固定返回 done。检查第二次模型请求中的工具消息，才能直接验证工具读取和回填两个环节。工具可能给内容添加行号，所以使用包含判断。</p>\n</details>\n<details>\n<summary>自测二 · 如何把这套方法迁移到下一阶段的 Git 助手？</summary>\n<p>在临时仓库创建一条已知提交，模拟模型请求只读查询。按调用 ID 找到返回结果，核对提交哈希和分支，再验证查询前后工作区状态一致。摘要正确性和工具返回事实应分别测试。</p>\n</details>\n"
    }
  },
  "weeks": [
    {
      "title": "跟踪一条消息",
      "phase": "B",
      "days": [
        {
          "id": 1,
          "title": "跟踪一次工具调用",
          "html": "完成<a href=\"#lesson\">第一课</a>，记录三种场景的模型请求与工具执行次数。"
        },
        {
          "id": 2,
          "title": "发送第一条消息",
          "html": "进入<a href=\"#startup\">第二课</a>，配置模型，发送一条消息。没有密钥时先阅读模拟测试。"
        },
        {
          "id": 3,
          "title": "对比两个入口",
          "html": "在<a href=\"#map\">知识图谱</a>中找出 CLI 与 WebUI 消息汇合的位置。"
        },
        {
          "id": 4,
          "title": "拆解模型上下文",
          "html": "找到系统指令、历史消息和用户输入的来源。"
        },
        {
          "id": 5,
          "title": "跟踪工具结果",
          "html": "解释调用 ID 如何关联请求和结果。"
        }
      ]
    },
    {
      "title": "理解状态与故障",
      "phase": "B",
      "days": [
        {
          "id": 6,
          "title": "会话和记忆",
          "html": "用两个会话区分聊天历史与长期偏好。"
        },
        {
          "id": 7,
          "title": "停止条件",
          "html": "比较正常结束、超限与工具失败。"
        },
        {
          "id": 8,
          "title": "提交分析",
          "html": "运行 <code>git show --stat 37c2af8ff</code>，定位消息投递模块。"
        },
        {
          "id": 9,
          "title": "重启回执",
          "html": "对比设置页重启与聊天命令的历史记录。"
        },
        {
          "id": 10,
          "title": "画出时序图",
          "html": "为调用链上的每条边找到一个函数或测试。"
        }
      ]
    },
    {
      "title": "做第一个扩展",
      "phase": "C",
      "days": [
        {
          "id": 11,
          "title": "日报 Skill",
          "html": "定义提交证据和未提交工作的输出格式。"
        },
        {
          "id": 12,
          "title": "代码统计",
          "html": "统计工作区 Python 文件和物理行数。"
        },
        {
          "id": 13,
          "title": "注册工具",
          "html": "实现 Tool 接口，沿用工作区权限检查。"
        },
        {
          "id": 14,
          "title": "边界测试",
          "html": "验证空目录、不可读文件、符号链接及越界路径。"
        },
        {
          "id": 15,
          "title": "接入 MCP",
          "html": "用可信的本地只读服务比较扩展成本。"
        }
      ]
    },
    {
      "title": "交付 Git 助手 v0.1",
      "phase": "C",
      "days": [
        {
          "id": 16,
          "title": "查询协议",
          "html": "区分分支、HEAD、暂存、未暂存及未跟踪文件。"
        },
        {
          "id": 17,
          "title": "只读查询",
          "html": "在临时仓库限制工作目录和返回数量。"
        },
        {
          "id": 18,
          "title": "生成日报",
          "html": "按时区筛选提交，保留短哈希。"
        },
        {
          "id": 19,
          "title": "异常场景",
          "html": "覆盖空仓库、分离 HEAD 和无权限目录。"
        },
        {
          "id": 20,
          "title": "验收演示",
          "html": "对照 Git 实际输出，生成本地周报。"
        }
      ]
    },
    {
      "title": "独立实现最小运行循环",
      "phase": "D",
      "days": [
        {
          "id": 21,
          "title": "定义模块",
          "html": "画出入口、模型、工具和会话的依赖关系。"
        },
        {
          "id": 22,
          "title": "模拟模型",
          "html": "重放第一课三个场景。"
        },
        {
          "id": 23,
          "title": "实现循环",
          "html": "分别限制轮数与调用次数，校验工具参数。"
        },
        {
          "id": 24,
          "title": "隔离会话",
          "html": "交错请求，重启后验证历史。"
        },
        {
          "id": 25,
          "title": "切换真实模型",
          "html": "记录请求次数和延迟，保留模拟测试。"
        }
      ]
    },
    {
      "title": "确定架构并交付 v0.2",
      "phase": "D",
      "days": [
        {
          "id": 26,
          "title": "对比实现",
          "html": "使用相同输入对比两套实现。"
        },
        {
          "id": 27,
          "title": "故障演练",
          "html": "模拟超时、工具失败和进程中断。"
        },
        {
          "id": 28,
          "title": "架构决策",
          "html": "比较升级成本、权限、测试和可扩展性。"
        },
        {
          "id": 29,
          "title": "交付准备",
          "html": "编写启动、配置、测试和回退说明。"
        },
        {
          "id": 30,
          "title": "干净环境复现",
          "html": "记录验收结论和限制，交付个人版。"
        }
      ]
    }
  ],
  "map": [
    {
      "question": "命令从哪里开始？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/__main__.py\">入口</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/cli/agent.py\">CLI</a>",
      "verify": "找到 process_direct"
    },
    {
      "question": "谁接收消息？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/bus/events.py\">消息结构</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/loop.py\">AgentLoop</a>",
      "verify": "比较直接调用和消息队列"
    },
    {
      "question": "模型能看到什么？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/context.py\">上下文</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/skills.py\">技能</a>",
      "verify": "对照历史和本轮输入"
    },
    {
      "question": "如何选择模型？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/providers/registry.py\">注册表</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/providers/routing.py\">路由</a>",
      "verify": "切换模型预设"
    },
    {
      "question": "为什么要多次请求模型？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/runner.py\">AgentRunner</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/tools/execution.py\">工具执行</a>",
      "verify": "<a href=\"#lesson\">第一课</a>"
    },
    {
      "question": "历史保存在哪里？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/session/state.py\">会话状态</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/memory.py\">记忆</a>",
      "verify": "比较两个会话"
    },
    {
      "question": "回执发送给谁？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/turn_delivery.py\">投递</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/webui/transcript.py\">历史</a>",
      "verify": "重启并查看回执"
    },
    {
      "question": "如何扩展？",
      "first": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/tools/base.py\">工具接口</a>",
      "then": "<a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/tools/registry.py\">注册表</a>",
      "verify": "实现只读 Git 工具"
    }
  ],
  "sourceUrl": "https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/",
  "mapHtml": "<h2>从问题进入源码</h2>\n<table>\n<thead>\n<tr>\n<th>我想知道</th>\n<th>先打开</th>\n<th>再追踪</th>\n<th>动手验证</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>命令从哪里开始？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/__main__.py\">入口</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/cli/agent.py\">CLI</a></td>\n<td>找到 process_direct</td>\n</tr>\n<tr>\n<td>谁接收消息？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/bus/events.py\">消息结构</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/loop.py\">AgentLoop</a></td>\n<td>比较直接调用和消息队列</td>\n</tr>\n<tr>\n<td>模型能看到什么？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/context.py\">上下文</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/skills.py\">技能</a></td>\n<td>对照历史和本轮输入</td>\n</tr>\n<tr>\n<td>如何选择模型？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/providers/registry.py\">注册表</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/providers/routing.py\">路由</a></td>\n<td>切换模型预设</td>\n</tr>\n<tr>\n<td>为什么要多次请求模型？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/runner.py\">AgentRunner</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/tools/execution.py\">工具执行</a></td>\n<td><a href=\"#lesson\">第一课</a></td>\n</tr>\n<tr>\n<td>历史保存在哪里？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/session/state.py\">会话状态</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/memory.py\">记忆</a></td>\n<td>比较两个会话</td>\n</tr>\n<tr>\n<td>回执发送给谁？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/turn_delivery.py\">投递</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/webui/transcript.py\">历史</a></td>\n<td>重启并查看回执</td>\n</tr>\n<tr>\n<td>如何扩展？</td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/tools/base.py\">工具接口</a></td>\n<td><a href=\"https://github.com/HKUDS/nanobot/blob/37c2af8ffc86c5adf0a9e42732e26722d8a4260b/nanobot/agent/tools/registry.py\">注册表</a></td>\n<td>实现只读 Git 工具</td>\n</tr>\n</tbody>\n</table>\n",
  "lessonHtml": "<h2>1. 先运行实验</h2>\n<p>从仓库根目录执行。三个测试使用模拟模型和工具，不需要 API 密钥。</p>\n<pre><code class=\"language-bash\">source .venv/bin/activate\npython -m pytest -q tests/agent/test_runner_core.py -k 'preserves_reasoning_fields_and_tool_results or returns_max_iterations_fallback or uses_no_tools_finalization_after_max_iterations'\n</code></pre>\n<h2>2. 从命令行走到运行循环</h2>\n<p>单次 CLI 调用经由 run_once 进入 AgentLoop.process_direct。它包装消息、获取会话锁，再交给 _process_message。普通模型对话经过 _run_turn 和 _run_agent_loop，最后由 AgentRunner.run 接收执行参数。上面的测试从运行循环开始。可以在<a href=\"#map\">知识图谱</a>对比渠道消息的入口。</p>\n<h2>3. 工具结果怎样回到模型</h2>\n<p>选择「执行工具」，查看 tool_call_id。执行器按 ID 配对结果，把工具消息追加到历史。选择「再次请求模型」，切换到测试用例，在 captured_second_call 中查看第二次请求。正常场景到这里已拿到 done。</p>\n<h2>4. 比较超限结果</h2>\n<table>\n<thead>\n<tr>\n<th>场景</th>\n<th>模型请求</th>\n<th>工具执行</th>\n<th>最终输出</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>正常完成</td>\n<td>2</td>\n<td>1</td>\n<td>done</td>\n</tr>\n<tr>\n<td>超限总结</td>\n<td>3</td>\n<td>2</td>\n<td>模型总结</td>\n</tr>\n<tr>\n<td>超限兜底</td>\n<td>3</td>\n<td>2</td>\n<td>框架提示</td>\n</tr>\n</tbody>\n</table>\n<details>\n<summary>自测一 · 为什么超限后还有一次请求？</summary>\n<p>启用超限收尾时，运行器带着已有证据再请求模型，并传入 tools=None。如果返回值仍要求调用工具，运行器会采用预设提示。</p>\n</details>\n<details>\n<summary>自测二 · 如何证明没有重复查询？</summary>\n<p>核对 tools.execute.await_count 和请求次数。一轮可能有多个工具请求，只看轮数无法证明执行次数。</p>\n</details>\n<h2>5. 迁移到真实场景</h2>\n<p>配置支持工具调用的模型后，选择示例工作区，运行 <code>nanobot agent -m &quot;使用目录工具列出顶层文件&quot;</code>。记录观察到的工具和回复。真实模型可能采取其他路径。</p>\n",
  "planHtml": "<h1>从读懂 nanobot 到开发自己的智能助手</h1>\n<p>工作台的「源码课堂」提供前十课的选择器，学习计划的前十项任务也能直接打开课程。每周学习五天，每天 60～120 分钟。第 2 周画出一次调用的时序图，第 4 周交付 Git 助手 v0.1，第 6 周对比独立原型并交付 v0.2。</p>\n<h2>验收与学习记录</h2>\n<p>用临时仓库测试正常提交、混合工作区状态、空仓库、分离 HEAD、无提交日期和越权访问。核对查询前后状态一致，报告有提交依据，跨会话不串话。每次记录问题、预测、调用链、复现命令、实际结果、设计影响和下一步。</p>\n<p>在仓库根目录运行 <code>python docs/learning/build_web.py</code> 刷新内容，再运行 <code>python -m http.server 3000 --directory docs/learning/web</code>。源码取自 Git 基线 <code>37c2af8ff</code>。</p>\n",
  "steps": [
    [
      {
        "text": "这里走 initial_messages 分支。运行器把初始消息复制到本轮列表，后面追加工具结果时会用到它。此时还没有请求模型。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 391,
            "end": 398,
            "focus": 393,
            "code": "if spec.initial_messages is None:\n    raise ValueError(\"initial_messages is required without transcript_input\")\nmessages = list(spec.initial_messages)\nreturn messages, ContextCompactionState.from_messages(\n    messages,\n    consolidate_history,\n    spec.consolidate_provider_compaction,\n)"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 245,
            "end": 254,
            "focus": 246,
            "code": "result = await runner.run(make_run_spec(provider,\n    initial_messages=[\n        {\"role\": \"system\", \"content\": \"system\"},\n        {\"role\": \"user\", \"content\": \"do task\"},\n    ],\n    tools=tools,\n    model=\"test-model\",\n    max_iterations=3,\n    max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,\n))"
          }
        ]
      },
      {
        "text": "await 等待模型适配器返回。切到测试用例，查看模拟模型怎样提出 list_dir 请求。此时只拿到了调用参数，目录工具尚未执行。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 1001,
            "end": 1006,
            "focus": 1005,
            "code": "if spec.hook is not None:\n    await spec.hook.before_model_request()\nawait emit(\"started\")\n_raise_if_cancelling()\nresponse = await spec.runtime.provider.chat_stream_with_retry(**kwargs)\n_raise_if_cancelling()"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 226,
            "end": 231,
            "focus": 231,
            "code": "async def chat_stream_with_retry(*, messages, **kwargs):\n    call_count[\"n\"] += 1\n    if call_count[\"n\"] == 1:\n        return LLMResponse(\n            content=\"thinking\",\n            tool_calls=[ToolCallRequest(id=\"call_1\", name=\"list_dir\", arguments={\"path\": \".\"})],"
          }
        ]
      },
      {
        "text": "工具完成后，按调用 ID 从结果表中取值。tool_call_id 把这条工具消息和原请求配对，即使多个请求使用相同的工具名也能区分。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 593,
            "end": 600,
            "focus": 597,
            "code": "for tool_call in response.tool_calls:\n    entry = completed_by_id.get(tool_call.id)\n    tool_message: dict[str, Any] = {\n        \"role\": \"tool\",\n        \"tool_call_id\": tool_call.id,\n        \"name\": tool_call.name,\n    }\n    if entry is not None:"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 239,
            "end": 242,
            "focus": 242,
            "code": "provider.chat_stream_with_retry = chat_stream_with_retry\ntools = MagicMock()\ntools.get_definitions.return_value = []\ntools.execute = AsyncMock(return_value=\"tool result\")"
          }
        ]
      },
      {
        "text": "回调已将工具结果追加到消息列表。continue 进入下一轮，测试把第二次请求保存到 captured_second_call，随后返回 done。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 652,
            "end": 657,
            "focus": 657,
            "code": "    on_settled=settle_tool_results,\n)\nempty_content_retries = 0\nlength_recovery_parts.clear()\nawait hook.after_iteration(context)\ncontinue"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 236,
            "end": 237,
            "focus": 236,
            "code": "captured_second_call[:] = messages\nreturn LLMResponse(content=\"done\", tool_calls=[], usage=None)"
          }
        ]
      },
      {
        "text": "没有新的工具请求。运行器记录最终文本并退出循环。测试同时核对回复是 done，工具列表中只有一次 list_dir。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 880,
            "end": 885,
            "focus": 885,
            "code": "else:\n    final_content = clean\ncontext.final_content = final_content\ncontext.stop_reason = stop_reason\nawait hook.after_iteration(context)\nbreak"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 256,
            "end": 260,
            "focus": 256,
            "code": "assert result.final_content == \"done\"\nassert result.tools_used == [\"list_dir\"]\nassert result.tool_events == [\n    {\"name\": \"list_dir\", \"status\": \"ok\", \"detail\": \"tool result\"}\n]"
          }
        ]
      }
    ],
    [
      {
        "text": "这里走 initial_messages 分支。运行器把初始消息复制到本轮列表，后面追加工具结果时会用到它。此时还没有请求模型。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 391,
            "end": 398,
            "focus": 393,
            "code": "if spec.initial_messages is None:\n    raise ValueError(\"initial_messages is required without transcript_input\")\nmessages = list(spec.initial_messages)\nreturn messages, ContextCompactionState.from_messages(\n    messages,\n    consolidate_history,\n    spec.consolidate_provider_compaction,\n)"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 642,
            "end": 650,
            "focus": 644,
            "code": "runner = AgentRunner()\nresult = await runner.run(make_run_spec(provider,\n    initial_messages=[{\"role\": \"user\", \"content\": \"inspect the repo\"}],\n    tools=tools,\n    model=\"test-model\",\n    max_iterations=2,\n    max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,\n    events=EventSink(publish),\n))"
          }
        ]
      },
      {
        "text": "await 等待模型适配器返回。切到测试用例，查看模拟模型怎样提出 list_dir 请求。此时只拿到了调用参数，目录工具尚未执行。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 1001,
            "end": 1006,
            "focus": 1005,
            "code": "if spec.hook is not None:\n    await spec.hook.before_model_request()\nawait emit(\"started\")\n_raise_if_cancelling()\nresponse = await spec.runtime.provider.chat_stream_with_retry(**kwargs)\n_raise_if_cancelling()"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 617,
            "end": 627,
            "focus": 624,
            "code": "async def chat_stream_with_retry(*, messages, tools=None, **kwargs):\n    calls.append({\"messages\": messages, \"tools\": tools})\n    if len(calls) <= 2:\n        return LLMResponse(\n            content=\"still working\",\n            tool_calls=[\n                ToolCallRequest(\n                    id=f\"call_{len(calls)}\",\n                    name=\"list_dir\",\n                    arguments={\"path\": \".\"},\n                )"
          }
        ]
      },
      {
        "text": "工具完成后，按调用 ID 从结果表中取值。tool_call_id 把这条工具消息和原请求配对，即使多个请求使用相同的工具名也能区分。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 593,
            "end": 600,
            "focus": 597,
            "code": "for tool_call in response.tool_calls:\n    entry = completed_by_id.get(tool_call.id)\n    tool_message: dict[str, Any] = {\n        \"role\": \"tool\",\n        \"tool_call_id\": tool_call.id,\n        \"name\": tool_call.name,\n    }\n    if entry is not None:"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 636,
            "end": 640,
            "focus": 640,
            "code": "\nprovider.chat_stream_with_retry = chat_stream_with_retry\ntools = MagicMock()\ntools.get_definitions.return_value = []\ntools.execute = AsyncMock(return_value=\"tool result\")"
          }
        ]
      },
      {
        "text": "回调完成后继续循环。模拟模型在前两次请求中都要求查询目录，第二次生成的调用 ID 是 call_2。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 652,
            "end": 657,
            "focus": 657,
            "code": "    on_settled=settle_tool_results,\n)\nempty_content_retries = 0\nlength_recovery_parts.clear()\nawait hook.after_iteration(context)\ncontinue"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 617,
            "end": 627,
            "focus": 624,
            "code": "async def chat_stream_with_retry(*, messages, tools=None, **kwargs):\n    calls.append({\"messages\": messages, \"tools\": tools})\n    if len(calls) <= 2:\n        return LLMResponse(\n            content=\"still working\",\n            tool_calls=[\n                ToolCallRequest(\n                    id=f\"call_{len(calls)}\",\n                    name=\"list_dir\",\n                    arguments={\"path\": \".\"},\n                )"
          }
        ]
      },
      {
        "text": "第二轮的请求也交给工具执行器。on_settled 指定结果处理函数。这里每轮只有一个请求，因此第二轮结束时工具共执行两次。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 642,
            "end": 653,
            "focus": 642,
            "code": "await execute_tool_calls(\n    spec.tools,\n    response.tool_calls,\n    concurrent=spec.concurrent_tools,\n    external_lookup_counts=external_lookup_counts,\n    workspace_violation_counts=workspace_violation_counts,\n    hook=hook,\n    context=context,\n    model_messages=messages_for_model,\n    compacted_tool_results=request_state.compacted_tool_results,\n    on_settled=settle_tool_results,\n)"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 659,
            "end": 662,
            "focus": 662,
            "code": "assert len(calls) == 3\nassert calls[-1][\"tools\"] is None\nassert \"tool-call budget\" in calls[-1][\"messages\"][-1][\"content\"]\nassert tools.execute.await_count == 2"
          }
        ]
      },
      {
        "text": "普通轮次用完后，运行器传入 tools=None，仍然调用模型进行收尾。对照测试中的两个计数，第三次模型请求没有触发第三次工具执行。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 1405,
            "end": 1413,
            "focus": 1408,
            "code": "_, kwargs = await self._prepare_model_request(\n    spec,\n    messages,\n    tools=None,\n    request_state=request_state,\n    transcript=transcript,\n)\n_raise_if_cancelling()\nresponse = await self._invoke_model(spec, request_state, kwargs)"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 659,
            "end": 662,
            "focus": 662,
            "code": "assert len(calls) == 3\nassert calls[-1][\"tools\"] is None\nassert \"tool-call budget\" in calls[-1][\"messages\"][-1][\"content\"]\nassert tools.execute.await_count == 2"
          }
        ]
      },
      {
        "text": "模型返回非空总结，运行器采用这段文本。停止原因仍为 max_iterations，说明用户拿到了阶段性结论，任务仍可能有后续工作。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 1391,
            "end": 1394,
            "focus": 1394,
            "code": "clean = hook.finalize_content(context, response.content)\nif is_blank_text(clean):\n    return None, usage\nreturn clean, usage"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 652,
            "end": 657,
            "focus": 652,
            "code": "assert result.stop_reason == \"max_iterations\"\nassert result.final_content == \"Read the directory twice. More investigation remains.\"\nassert result.messages[-1] == {\n    \"role\": \"assistant\",\n    \"content\": \"Read the directory twice. More investigation remains.\",\n    \"_meta\": {\"response_input_ids\": []},"
          }
        ]
      }
    ],
    [
      {
        "text": "这里走 initial_messages 分支。运行器把初始消息复制到本轮列表，后面追加工具结果时会用到它。此时还没有请求模型。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 391,
            "end": 398,
            "focus": 393,
            "code": "if spec.initial_messages is None:\n    raise ValueError(\"initial_messages is required without transcript_input\")\nmessages = list(spec.initial_messages)\nreturn messages, ContextCompactionState.from_messages(\n    messages,\n    consolidate_history,\n    spec.consolidate_provider_compaction,\n)"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 588,
            "end": 595,
            "focus": 590,
            "code": "runner = AgentRunner()\nresult = await runner.run(make_run_spec(provider,\n    initial_messages=[],\n    tools=tools,\n    model=\"test-model\",\n    max_iterations=2,\n    max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,\n))"
          }
        ]
      },
      {
        "text": "await 等待模型适配器返回。切到测试用例，查看模拟模型怎样提出 list_dir 请求。此时只拿到了调用参数，目录工具尚未执行。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 1001,
            "end": 1006,
            "focus": 1005,
            "code": "if spec.hook is not None:\n    await spec.hook.before_model_request()\nawait emit(\"started\")\n_raise_if_cancelling()\nresponse = await spec.runtime.provider.chat_stream_with_retry(**kwargs)\n_raise_if_cancelling()"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 579,
            "end": 583,
            "focus": 582,
            "code": "provider = MagicMock(spec=LLMProvider)\nprovider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(\n    content=\"still working\",\n    tool_calls=[ToolCallRequest(id=\"call_1\", name=\"list_dir\", arguments={\"path\": \".\"})],\n))"
          }
        ]
      },
      {
        "text": "工具完成后，按调用 ID 从结果表中取值。tool_call_id 把这条工具消息和原请求配对，即使多个请求使用相同的工具名也能区分。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 593,
            "end": 600,
            "focus": 597,
            "code": "for tool_call in response.tool_calls:\n    entry = completed_by_id.get(tool_call.id)\n    tool_message: dict[str, Any] = {\n        \"role\": \"tool\",\n        \"tool_call_id\": tool_call.id,\n        \"name\": tool_call.name,\n    }\n    if entry is not None:"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 584,
            "end": 586,
            "focus": 586,
            "code": "tools = MagicMock()\ntools.get_definitions.return_value = []\ntools.execute = AsyncMock(return_value=\"tool result\")"
          }
        ]
      },
      {
        "text": "循环再次请求模型。这个用例使用固定的模拟返回值，所以第二次仍收到 call_1。观察执行次数要看计数器。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 652,
            "end": 657,
            "focus": 657,
            "code": "    on_settled=settle_tool_results,\n)\nempty_content_retries = 0\nlength_recovery_parts.clear()\nawait hook.after_iteration(context)\ncontinue"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 579,
            "end": 583,
            "focus": 582,
            "code": "provider = MagicMock(spec=LLMProvider)\nprovider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(\n    content=\"still working\",\n    tool_calls=[ToolCallRequest(id=\"call_1\", name=\"list_dir\", arguments={\"path\": \".\"})],\n))"
          }
        ]
      },
      {
        "text": "第二轮的请求也交给工具执行器。on_settled 指定结果处理函数。这里每轮只有一个请求，因此第二轮结束时工具共执行两次。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 642,
            "end": 653,
            "focus": 642,
            "code": "await execute_tool_calls(\n    spec.tools,\n    response.tool_calls,\n    concurrent=spec.concurrent_tools,\n    external_lookup_counts=external_lookup_counts,\n    workspace_violation_counts=workspace_violation_counts,\n    hook=hook,\n    context=context,\n    model_messages=messages_for_model,\n    compacted_tool_results=request_state.compacted_tool_results,\n    on_settled=settle_tool_results,\n)"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 604,
            "end": 606,
            "focus": 606,
            "code": "assert provider.chat_stream_with_retry.await_count == 3\nassert provider.chat_stream_with_retry.await_args_list[-1].kwargs[\"tools\"] is None\nassert tools.execute.await_count == 2"
          }
        ]
      },
      {
        "text": "普通轮次用完后，运行器传入 tools=None，仍然调用模型进行收尾。对照测试中的两个计数，第三次模型请求没有触发第三次工具执行。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 1405,
            "end": 1413,
            "focus": 1408,
            "code": "_, kwargs = await self._prepare_model_request(\n    spec,\n    messages,\n    tools=None,\n    request_state=request_state,\n    transcript=transcript,\n)\n_raise_if_cancelling()\nresponse = await self._invoke_model(spec, request_state, kwargs)"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 604,
            "end": 606,
            "focus": 606,
            "code": "assert provider.chat_stream_with_retry.await_count == 3\nassert provider.chat_stream_with_retry.await_args_list[-1].kwargs[\"tools\"] is None\nassert tools.execute.await_count == 2"
          }
        ]
      },
      {
        "text": "模型在禁用工具后仍提出调用，1374 行的条件成立，1382 行返回空结果。普通超限路径在 913 行改用预设提示。测试确认工具仅执行两次。",
        "sources": [
          {
            "path": "nanobot/agent/runner.py",
            "start": 1374,
            "end": 1382,
            "focus": 1382,
            "code": "if response.finish_reason == \"error\" or response.has_tool_calls:\n    logger.warning(\n        \"Budget-exhausted finalization returned finish_reason='{}' \"\n        \"with {} tool call(s) for {}; using fallback\",\n        response.finish_reason,\n        len(response.tool_calls),\n        spec.session_key or \"default\",\n    )\n    return None, usage"
          },
          {
            "path": "tests/agent/test_runner_core.py",
            "start": 597,
            "end": 606,
            "focus": 606,
            "code": "assert result.stop_reason == \"max_iterations\"\nassert result.final_content == (\n    \"I reached the maximum number of tool call iterations (2) \"\n    \"without completing the task. You can try breaking the task into smaller steps.\"\n)\nassert result.messages[-1][\"role\"] == \"assistant\"\nassert result.messages[-1][\"content\"] == result.final_content\nassert provider.chat_stream_with_retry.await_count == 3\nassert provider.chat_stream_with_retry.await_args_list[-1].kwargs[\"tools\"] is None\nassert tools.execute.await_count == 2"
          },
          {
            "path": "nanobot/agent/runner.py",
            "start": 906,
            "end": 913,
            "focus": 913,
            "code": "if terminal_content is None:\n    if goal_overrun and spec.finalize_on_max_iterations:\n        terminal_content = EMPTY_FINAL_RESPONSE_MESSAGE\n        stop_reason = \"empty_final_response\"\n        error = terminal_content\n        pending_stream_content = terminal_content\n    else:\n        terminal_content = self._max_iterations_fallback(spec)"
          }
        ]
      }
    ]
  ]
};
