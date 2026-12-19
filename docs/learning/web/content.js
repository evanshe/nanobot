window.LEARN = {
  "startup": {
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
  "planHtml": "<h1>从读懂 nanobot 到开发自己的智能助手</h1>\n<p>每周学习五天，每天 60～120 分钟。第 2 周画出一次调用的时序图，第 4 周交付 Git 助手 v0.1，第 6 周对比独立原型并交付 v0.2。</p>\n<h2>验收与学习记录</h2>\n<p>用临时仓库测试正常提交、混合工作区状态、空仓库、分离 HEAD、无提交日期和越权访问。核对查询前后状态一致，报告有提交依据，跨会话不串话。每次记录问题、预测、调用链、复现命令、实际结果、设计影响和下一步。</p>\n<p>在仓库根目录运行 <code>python docs/learning/build_web.py</code> 刷新内容，再运行 <code>python -m http.server 3000 --directory docs/learning/web</code>。源码取自 Git 基线 <code>37c2af8ff</code>。</p>\n",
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
