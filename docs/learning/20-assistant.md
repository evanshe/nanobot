# 第二十课 · Git 智能助手 v0.1 综合实战

输入「生成 2026-01-02 的 Git 日报」，让真实的 AgentRunner 调用只读工具，再用离线模型替身把结果整理成可核对的日报。实验使用临时仓库，无需模型密钥。

## 明确查询范围

- 准备样本｜docs/learning/labs/lesson20.py:83-87:84｜docs/learning/labs/lesson17.py:76-85:80｜demo_repo 在临时目录创建 main 分支和两次提交。先把日期写在纸上，预测哪条提交应出现在 1 月 2 日的日报中。离开上下文后临时目录自动清理。
- 固定仓库｜docs/learning/labs/lesson20.py:17-25:20｜nanobot/agent/tools/base.py:150-159:157｜工具构造时绑定目录。模型只能看到空参数对象，额外字段被禁止。read_only 提示调度器该工具可只读执行，实际可访问的目录与操作由程序约束。
- 读取快照｜docs/learning/labs/lesson20.py:27-30:29｜docs/learning/labs/lesson17.py:36-46:43｜第 17 课的 query 会等待 Git 子进程，放入工作线程可以避免阻塞事件循环。这里先返回完整查询快照，后面的日报函数再按日期筛选。默认查询只包含最近五条提交。

## 组装运行器

- 注册工具｜docs/learning/labs/lesson20.py:60-65:64｜nanobot/agent/tools/registry.py:36-43:42｜创建全新的注册表，只把 git_snapshot 放进去。注册表按名字保存实例，后面会用这个名字把模型的请求交给绑定了临时目录的工具。
- 设置输入｜docs/learning/labs/lesson20.py:65-73:67｜nanobot/agent/runner.py:118-125:122｜把用户消息、模型配置和注册表交给 AgentRunSpec。max_iterations 是本次允许的普通轮次上限。模型替身从构造参数得到日期，只演示固定对话协议，没有自然语言日期解析功能。
- 配置历史｜docs/learning/labs/lesson20.py:55-57:57｜nanobot/agent/runner.py:372-378:377｜即使只演示一轮问答，运行器仍要求提供整理历史的回调。这里的 no_summary 返回 None，本次短对话不需要额外调用模型生成摘要。

## 跟踪两次请求

- 模型选工具｜docs/learning/labs/lesson20.py:42-47:46｜nanobot/providers/base.py:1113-1123:1115｜运行器通过服务商的流式接口进入默认 chat 实现路径。模拟模型先核对工具列表，再返回调用 ID 为 git_1 的请求。此时尚未读取模型所需的仓库信息。
- 执行查询｜nanobot/agent/runner.py:642-653:642｜nanobot/agent/tools/registry.py:197-206:205｜运行器把工具请求交给执行器。注册表检查名称和参数后，真正等待工具的 execute 方法完成。模型提出一次请求与工具成功执行一次是两个需要分别观察的事件。
- 配对回填｜docs/learning/labs/lesson20.py:49-52:49｜nanobot/agent/runner.py:595-606:597｜第二次进入 chat 时，从消息列表找到角色为 tool 且调用 ID 为 git_1 的唯一结果。即使工具名字相同，也可以用不同调用 ID 区分同一对话里的多次查询。

## 交付并验收

- 生成日报｜docs/learning/labs/lesson20.py:49-52:52｜docs/learning/labs/lesson18.py:39-50:42｜把工具消息解码为快照，交给第 18 课的 report。日报先按上海时间筛选提交，再验证摘要与哈希。暂存区和未跟踪文件反映查询时刻的状态，不能据此推断文件何时改动。
- 核对执行次数｜docs/learning/labs/lesson20.py:74-80:77｜nanobot/agent/runner.py:924-933:927｜先检查正常停止和使用过的工具，再验证模型调用两次、工具执行一次。若输出看似正确却发生了重复调用，计数断言会暴露问题。
- 对照原始证据｜docs/learning/labs/lesson20.py:83-91:89｜docs/learning/labs/lesson17.py:93-101:101｜验收程序额外读取运行前后的 Git 快照，验证工具链的日报与直接生成的日报相同，并检查快照字段保持不变。两次对照读取不计入模型触发的工具调用。这项检查不比较每个文件的字节内容。

## 动手验证

安装项目依赖并确认 Git 可用，在仓库根目录执行下面的命令。

```bash
python docs/learning/run.py 20
```

**通过标准**　看到「模拟模型请求 2 次，真实工具执行 1 次」以及「第 20 课通过」。日报显示 main 分支，已提交区域只有带短哈希的「添加 tasks.md」。未提交区域分别列出已暂存的 notes.md、未暂存的 tasks.md 和未跟踪的 draft file.md。短哈希以当前机器生成的提交为准。

**变式**　在仓库根目录启动 Python，粘贴以下代码，将日期切换到 1 月 3 日。预期已提交区域显示「无提交」，三类工作区变更仍在。实验只在自己的临时仓库中执行。

```python
import asyncio
from docs.learning.labs.lesson20 import demo_repo, run_assistant

with demo_repo() as root:
    text = asyncio.run(run_assistant(root, "2026-01-03"))
    assert "无提交" in text and "draft file.md" in text
    print(text)
```

<details>
<summary>为什么两次请求只执行了一次工具？</summary>

第一次模拟模型提出查询，第二次消费已返回的快照并给出文本。第二次响应中的工具调用列表为空。

</details>

<details>
<summary>能否直接把这个实验用于统计任意仓库的全部当日提交？</summary>

默认快照只取最近五条，日报仅覆盖该范围。要覆盖完整自然日，需要明确分支范围，在查询层处理时间区间和分页，再用超过五条提交的样本验收。

</details>
