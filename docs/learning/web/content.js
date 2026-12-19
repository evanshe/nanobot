window.LEARN = {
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
          "html": "配置模型，发送一条消息。没有密钥时先阅读模拟测试。"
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
