# 第十课 · 从一条消息到可验证的读文件助手

用一个临时文件把消息、上下文、模型、工具和会话串起来。用户说“读一下笔记”，模型请求两次，上下文提供器只调用一次。最后亲手验证第二次模型请求是否真的拿到了文件内容。

## 准备实验

- 创建工作区｜tests/agent/test_loop_runner_integration.py:276-282:276｜tests/agent/test_loop_runner_integration.py:289-298:292｜测试把 hello 写入临时目录的 note.txt，并让 AgentLoop 使用这个目录。模型由模拟对象扮演，读文件工具仍会访问真实的临时文件。整个实验无需模型密钥。
- 规定模型行为｜tests/agent/test_loop_runner_integration.py:280-291:285｜nanobot/agent/runner.py:1001-1006:1005｜模拟模型第一次提出 read_file 请求，调用 ID 为 call_read，第二次直接回答 done。即使工具执行失败，预设答案也可能照常出现。验收时要看模型实际收到了什么。
- 送入用户消息｜tests/agent/test_loop_runner_integration.py:300-307:302｜nanobot/bus/events.py:28-37:34｜测试直接调用 _process_message，将渠道、发送者、会话地址和用户文本装进 InboundMessage。这里跳过终端解析和队列调度，可以独立验证进入主循环后的行为。

## 准备对话

- 取得会话｜nanobot/agent/loop.py:1827-1834:1834｜nanobot/agent/loop.py:1898-1908:1903｜主循环按会话键取得状态，再按顺序恢复、压缩、检查命令。普通用户消息继续构建输入、运行、保存和组装回复。先记住这些阶段，再观察哪些工作在多次模型请求之间复用。
- 采集运行信息｜nanobot/agent/loop.py:2188-2193:2192｜tests/agent/test_loop_runner_integration.py:293-300:297｜用户轮次在构建阶段解析运行时上下文。实验注册的 provide_context 每次调用都会使计数器加一，并返回 frozen context。模型请求次数和这个计数器反映两种不同的工作。
- 拼装输入｜nanobot/agent/loop.py:778-785:785｜nanobot/agent/context.py:334-344:343｜TranscriptInput 把历史记录、本轮消息和上下文块分开保存。构建用户消息时再合并文本和上下文。这个设计让后续模型迭代能够沿用同一次采集的内容。
- 交给运行器｜nanobot/agent/loop.py:1285-1293:1291｜nanobot/agent/runner.py:379-390:385｜AgentLoop 把结构化输入、工具和迭代上限装进执行参数。AgentRunner 用构建器准备消息。第一课直接提供初始消息的单元测试跳过了这段组装过程，本次集成测试覆盖了它。

## 读文件并返回结果

- 分派工具｜nanobot/agent/runner.py:642-653:642｜nanobot/agent/tools/execution.py:186-193:190｜运行器从模型响应中取出工具请求，交给执行器。执行器拿到具体工具后调用 execute。对照本例的参数，检查传入的是工作区内的 note.txt。
- 读取内容｜nanobot/agent/tools/filesystem.py:285-294:289｜tests/agent/test_loop_runner_integration.py:281-288:286｜read_file 通过工作区文件服务读取给定路径。若文件不存在，工具会返回错误。实验中写入和读取的文件名必须一致，稍后可以故意改动其中一处来验证断言是否有效。
- 配对与回填｜nanobot/agent/runner.py:590-599:597｜nanobot/agent/runner.py:615-622:615｜结果按调用 ID 配对，随后以工具消息追加到对话里。第二次请求应能找到 role 为 tool、tool_call_id 为 call_read 的那条消息。按这两个字段定位，可以避免误把用户文本中的 hello 当成工具结果。

## 保存与验收

- 整理本轮输出｜nanobot/agent/loop.py:2280-2285:2282｜nanobot/agent/loop.py:2325-2331:2326｜主循环分别保留给用户的最终文本和完整消息列表。保存逻辑使用消息列表，并接收输入是否已提前保存的标志。仅检查 done 这一句，无法判断中间工具是否成功。
- 核对消息视图｜nanobot/agent/loop.py:2368-2374:2370｜tests/agent/test_loop_runner_integration.py:262-267:267｜出站回复由最终文本和投递信息组装。另一个 WebUI 引用测试说明，模型输入和内部会话记录可以包含引用片段，公开历史只展示用户原问题。三种视图要分别验收。
- 设计验收断言｜tests/agent/test_loop_runner_integration.py:309-312:310｜tests/agent/test_loop_runner_integration.py:280-291:290｜已有断言验证两次模型请求、一次上下文采集，以及两次请求都包含 frozen context。再加一条针对第二次请求中工具消息的检查，才能验证文件内容是否真的返回给模型。

## 动手验证

先在仓库根目录的开发环境中运行两个已有集成测试，基线应有 2 项通过。

```bash
python -m pytest -q tests/agent/test_loop_runner_integration.py -k "runtime_context_provider_runs_once_across_tool_iterations or webui_quote_reaches_model_without_leaking_into_public_history"
```

**阶段实战**　在同一个测试文件中复制 test_runtime_context_provider_runs_once_across_tool_iterations，连同上方的异步测试装饰器一起复制。把副本改名为 test_note_roundtrip，在函数末尾追加以下代码，保持四个空格的函数内缩进。

```python
    second = provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
    results = [
        msg for msg in second
        if msg.get("role") == "tool" and msg.get("tool_call_id") == "call_read"
    ]
    assert len(results) == 1
    assert "hello" in str(results[0]["content"])
```

```bash
python -m pytest -q tests/agent/test_loop_runner_integration.py::test_note_roundtrip
```

**验收标准**　正常输入时新测试通过。仅将副本中模型请求的路径改为 missing.txt，再运行时应在内容断言处失败。恢复路径后测试重新通过。记录三次结果，画出从 InboundMessage 到工具结果再回到模型的时序图，标明 call_read 出现的位置。

<details>
<summary>自测一 · 为什么不能直接判断最终回复中是否含有 hello？</summary>

模拟模型第二次固定返回 done。检查第二次模型请求中的工具消息，才能直接验证工具读取和回填两个环节。工具可能给内容添加行号，所以使用包含判断。

</details>

<details>
<summary>自测二 · 如何把这套方法迁移到下一阶段的 Git 助手？</summary>

在临时仓库创建一条已知提交，模拟模型请求只读查询。按调用 ID 找到返回结果，核对提交哈希和分支，再验证查询前后工作区状态一致。摘要正确性和工具返回事实应分别测试。

</details>
