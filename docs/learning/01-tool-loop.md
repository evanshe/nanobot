# 一次用户提问，模型会被调用几次？

## 1. 先运行实验

从仓库根目录执行。三个测试使用模拟模型和工具，不需要 API 密钥。

```bash
source .venv/bin/activate
python -m pytest -q tests/agent/test_runner_core.py -k 'preserves_reasoning_fields_and_tool_results or returns_max_iterations_fallback or uses_no_tools_finalization_after_max_iterations'
```

## 2. 从命令行走到运行循环

单次 CLI 调用经由 run_once 进入 AgentLoop.process_direct。它包装消息、获取会话锁，再交给 _process_message。普通模型对话经过 _run_turn 和 _run_agent_loop，最后由 AgentRunner.run 接收执行参数。上面的测试从运行循环开始。可以在[知识图谱](#map)对比渠道消息的入口。

## 3. 工具结果怎样回到模型

选择「执行工具」，查看 tool_call_id。执行器按 ID 配对结果，把工具消息追加到历史。选择「再次请求模型」，切换到测试用例，在 captured_second_call 中查看第二次请求。正常场景到这里已拿到 done。

## 4. 比较超限结果

|场景|模型请求|工具执行|最终输出|
|---|---|---|---|
|正常完成|2|1|done|
|超限总结|3|2|模型总结|
|超限兜底|3|2|框架提示|

<details>
<summary>自测一 · 为什么超限后还有一次请求？</summary>

启用超限收尾时，运行器带着已有证据再请求模型，并传入 tools=None。如果返回值仍要求调用工具，运行器会采用预设提示。

</details>

<details>
<summary>自测二 · 如何证明没有重复查询？</summary>

核对 tools.execute.await_count 和请求次数。一轮可能有多个工具请求，只看轮数无法证明执行次数。

</details>

## 5. 迁移到真实场景

配置支持工具调用的模型后，选择示例工作区，运行 `nanobot agent -m "使用目录工具列出顶层文件"`。记录观察到的工具和回复。真实模型可能采取其他路径。
