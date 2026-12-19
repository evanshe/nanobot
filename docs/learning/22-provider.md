# 第二十二课 · 用离线模型验证 Provider 接口

手工走完「查询分支 → 调用 Git → 生成摘要」的过程。模型由确定性规则模拟，仓库由 Git 临时创建。重点观察相同的输入如何得到相同的请求，以及工具结果怎样改变下一次回答。

## 准备模型与仓库

- 读懂接口｜docs/learning/labs/mybot/core.py:30-33:31｜docs/learning/labs/mybot/offline.py:8-16:9｜Provider 约定 complete 接受消息列表和工具说明，返回 Reply。OfflineProvider 提供相同的方法签名，无需继承具体服务商的类。类型注解方便静态检查，实际行为仍要由实验验证。
- 建立已知样本｜docs/learning/labs/lesson22.py:11-16:12｜docs/learning/labs/lesson17.py:78-89:88｜demo_repo 创建 main 分支和两次提交，再准备三类文件改动。先预测结果：notes.md 已暂存，tasks.md 未暂存，另有一个未跟踪文件。所有写入只发生在临时仓库。
- 注入工具｜docs/learning/labs/lesson22.py:12-17:14｜docs/learning/labs/mybot/git_tool.py:9-20:19｜git_tool 在组装时绑定工作树，注册表只把工具说明交给模型。此时模型拥有选择 git_snapshot 的信息，查询函数会等到执行阶段才读取仓库。

## 请求工具并回填

- 产生调用｜docs/learning/labs/mybot/offline.py:18-25:25｜docs/learning/labs/lesson22.py:15-21:17｜普通用户消息会请求 git_snapshot。只有一条输入时，按消息数量生成 git_1。这个简化规则适用于本课顺序追加的对话，无法替代通用的全局唯一标识。模拟模型也没有解析任意自然语言的能力。
- 检查可复现性｜docs/learning/labs/lesson22.py:17-21:18｜docs/learning/labs/mybot/core.py:15-18:18｜保持消息与工具定义不变，额外调用一次 complete，核对两个 Reply 相等。它只用于测试确定性。实验随后只消费第一次回复里的请求，并检查恰好有一项调用。
- 记录请求｜docs/learning/labs/lesson22.py:23-29:27｜docs/learning/labs/mybot/core.py:8-12:12｜先把 assistant 的工具请求放进消息列表。内部 Call.arguments 是字典，写进兼容聊天接口的 function.arguments 时编码为 JSON 字符串。请求 ID 仍然是 git_1。
- 执行并关联｜docs/learning/labs/lesson22.py:28-33:31｜docs/learning/labs/mybot/core.py:62-67:67｜注册表执行一次真实查询。把输出写成 role 为 tool 的消息，tool_call_id 对应上一步的请求 ID。再把这段更新后的对话交给同一个模型，让它看到查询结果。

## 核对最终答复

- 解析快照｜docs/learning/labs/mybot/offline.py:10-16:14｜docs/learning/labs/mybot/offline.py:27-36:31｜末条消息来自工具时，将本实验可信的 Git 快照 JSON 解码，取出分支、HEAD 前八位及三类文件计数。没有提交时显示「暂无提交」，分离状态下显示「分离 HEAD」。此实现只支持这一种工具结果。
- 对照事实｜docs/learning/labs/lesson22.py:33-37:35｜docs/learning/labs/lesson17.py:48-54:50｜测试额外调用 query 获得对照值，核对分支和短哈希，并确认最终回复没有新工具请求。对照读取由测试发起，与模型发出的那一次工具请求分开计数。
- 查询历史｜docs/learning/labs/lesson22.py:39-43:41｜docs/learning/labs/mybot/offline.py:18-21:19｜向对话追加最终答复和一条 history 请求，再传入空工具列表。模拟模型排除当前请求，只提取之前的 user 文本。断言核对结果恰好是最初的问题，未包含工具数据和助手答复。

## 动手验证

确认终端可以运行 Git。在仓库根目录执行以下命令，无需连接模型服务。

```bash
python docs/learning/run.py 22
```

**通过标准**　看到模型请求 git_snapshot，调用 ID 为 git_1。摘要包含 main、八位短哈希、已暂存 1、未暂存 1 和未跟踪 1。最后的历史查询只显示「当前分支和提交是什么？」。实验额外执行一次确定性对照、一次 Git 核验和一次历史查询。

**变式**　在仓库根目录启动 Python，给模型一条空仓库的工具结果。预期出现「暂无提交」且调用列表为空。再把分支改成 next，观察摘要跟随输入变化。

```python
import json
from docs.learning.labs.mybot.offline import OfflineProvider

data = dict(branch="main", head=None, commits=[], staged=[], unstaged=[], untracked=[])
message = {"role": "tool", "tool_call_id": "git_1", "content": json.dumps(data)}
reply = OfflineProvider().complete([message], [])
assert "暂无提交" in reply.text and not reply.calls
print(reply.text)
```

<details>
<summary>为什么模型收到相同问题时会重复提出同一次请求？</summary>

模拟模型依据传入的消息决定下一步。只有追加工具结果后，末条消息的角色才变为 tool，进入生成摘要的分支。第 23 课将把这种手动回填改成自动循环。

</details>

<details>
<summary>能用这个模拟模型证明真实服务一定会选对工具吗？</summary>

本课能验证模型接口、工具消息格式和快照摘要。在真实服务上，工具选择还取决于模型、提示词和工具说明，仍需独立验证。

</details>
