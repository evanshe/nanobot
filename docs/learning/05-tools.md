# 第五课 · 工具注册与执行机制

沿着「列出当前目录」追踪 list_dir，先看模型如何知道有这个工具，再看一次请求如何变成文件操作，最后核对结果怎样回到下一轮。

## 发现与注册

- 声明接口｜nanobot/agent/tools/filesystem.py:1092-1103:1100｜nanobot/agent/tools/filesystem.py:1114-1123:1116｜模型用 list_dir 称呼这个工具，Python 实现名叫 ListDirTool。参数约定里 path 必填，recursive 可选，max_entries 至少为 1。试着写出只查询当前目录的最小参数对象。
- 筛选工具｜nanobot/agent/tools/loader.py:49-60:53｜nanobot/agent/tools/loader.py:94-103:101｜加载器先找出可被发现的具体 Tool 子类，再检查当前作用域和启用条件。通过筛选后才调用 create。遇到工具缺失，先检查类是否被发现，再检查启用条件。
- 按名注册｜nanobot/agent/tools/loader.py:118-125:121｜nanobot/agent/tools/registry.py:36-43:42｜注册表以名称为键保存实例。注册动作还会清空定义缓存，让后续请求能看到变化。定位一次调用时，先用模型返回的名称查询注册表。

## 让模型选择

- 描述能力｜nanobot/agent/tools/base.py:150-159:157｜nanobot/agent/tools/registry.py:103-112:104｜to_schema 把名称、说明和参数转换为模型可读的函数定义。这里列出允许传入的内容，实际占用文件系统的操作要等执行阶段才发生。
- 发送定义｜nanobot/agent/runner.py:1042-1049:1046｜nanobot/agent/tools/registry.py:114-118:116｜运行器准备常规模型请求时取得工具定义。注册表分别排序内置工具与 MCP 工具，再按组拼接并缓存。稳定顺序有利于复用相同的提示前缀。
- 读懂请求｜tests/agent/test_runner_core.py:226-231:231｜nanobot/agent/runner.py:642-653:644｜第一课的模拟模型返回 call_1、list_dir 和当前目录参数。名称决定调用哪个工具，ID 决定结果属于哪一次请求。对照关联源码，找到运行器传入的 tool_calls。

## 调度与校验

- 划分批次｜nanobot/agent/tools/execution.py:323-333:326｜nanobot/agent/tools/execution.py:108-117:117｜开启并发后，连续且声明 concurrency_safe 的工具才可以同批执行。遇到不满足条件的请求，就先结束当前批次，让该请求单独执行。这样后续工作不会越过独占操作。
- 精确找名｜nanobot/agent/tools/registry.py:125-134:126｜tests/tools/test_tool_registry.py:64-75:70｜prepare_call 按名称查找。关联测试故意请求 readFile，系统只建议 read_file 并返回错误。即使名称相似，也需要模型重新发出正确的请求。
- 检查参数｜nanobot/agent/tools/registry.py:151-157:152｜nanobot/agent/tools/execution.py:161-172:168｜工具根据自己的参数约定检查输入。校验失败时，执行器生成错误反馈，正常调用路径到此中断。例如把 max_entries 设成 0 会违反本课开头的最小值限制。

## 执行与回填

- 调用实例｜nanobot/agent/tools/execution.py:186-194:190｜nanobot/agent/tools/filesystem.py:1134-1144:1138｜准备成功后，执行器将参数按名称展开，等待工具返回。list_dir 通过文件操作接口列出目录，把目录不存在和路径指向普通文件区分为两类错误。
- 记录结果｜nanobot/agent/tools/execution.py:102-106:103｜nanobot/agent/runner.py:593-600:594｜执行器先将结果保存在原请求索引对应的位置，再通知观察者。运行器按调用 ID 对应结果。即使并发任务完成的先后顺序不同，每条结果依然有明确归属。
- 继续对话｜nanobot/agent/runner.py:615-621:615｜nanobot/agent/runner.py:652-657:657｜回调将工具消息追加到对话，再由 continue 进入下一轮。现在模型可以读取目录查询的结果并组织答案。若回复遗漏文件，先对照工具返回内容和条数上限。

## 动手验证

在仓库根目录运行以下测试，观察工具排序、拼写错误和并发批次。先预测 readFile 会不会触发 read_file，再看断言。

```bash
python -m pytest -q tests/tools/test_tool_registry.py tests/agent/test_runner_tool_execution.py -k 'near_miss or batches or get_definitions_orders'
```

<details>
<summary>工具类已存在，为什么模型仍可能看不到它？</summary>

核对发现条件、作用域和 enabled，再确认它进入本轮使用的工具注册表。最后检查该请求是否携带定义，例如第一课中的超限收尾请求会禁用工具。

</details>

<details>
<summary>模型同时请求两次 list_dir，怎样区分不同目录的结果？</summary>

每次调用携带独立 ID，结果消息用 tool_call_id 关联请求。工具名相同，依然能按 ID 对上各自的结果。

</details>
