# 第四课 · 上下文与 Prompt 构建

假设你在新项目里问「根据之前的讨论写日报」。跟踪一次普通用户输入，分清项目规则、个人偏好、历史消息和本轮请求如何组成模型上下文。

## 收集输入

- 分离新旧｜nanobot/agent/loop.py:778-785:782｜nanobot/agent/loop.py:2253-2256:2255｜AgentLoop 把历史放进 history，把本轮原文放进 current_message。图片、摘要和运行时信息另有字段。检查模型是否重复看到用户输入时，可以先比对这两份数据。
- 绑定环境｜nanobot/agent/loop.py:1190-1196:1193｜nanobot/agent/loop.py:1285-1293:1292｜partial 提前绑定渠道、项目目录、记忆开关和定时任务能力。运行器收到构建函数和结构化输入后，就能按本次请求的环境组装消息。
- 选择路径｜nanobot/agent/runner.py:379-390:385｜nanobot/agent/context.py:279-288:282｜当 transcript_input 存在时，运行器要求提供构建器，并拒绝同时传入 initial_messages。构建器进入 build_transcript 后，先准备系统提示词。

## 拼装系统提示

- 写入身份｜nanobot/agent/context.py:91-101:93｜nanobot/agent/context.py:103-109:104｜系统提示从助手身份开始，再依次追加启动文件和工具使用约定。当项目路径与助手工作区不同，还会写入当前项目路径，为相对路径操作提供依据。
- 选择规则｜nanobot/agent/context.py:186-195:188｜tests/agent/test_context_builder.py:121-128:123｜AGENTS.md 从当前项目读取。启用记忆时，SOUL.md 和 USER.md 来自助手工作区。测试刻意在两个目录放置同名文件，断言能看出项目规则会变化，个人偏好仍随助手保留。
- 注入记忆｜nanobot/agent/context.py:111-117:114｜tests/agent/test_context_builder.py:140-145:145｜启用记忆且内容有效时，系统提示加入常驻记忆。测试中记忆包含一条 Wiki 链接，提示里可见链接，目标页面的具体部署区域没有自动展开。
- 装载技能｜nanobot/agent/context.py:119-125:123｜nanobot/agent/context.py:127-132:128｜常驻技能会加载正文，其余可用技能可以通过摘要供模型发现。构建摘要时排除已加载和禁用的技能，避免同一项重复占用上下文。

## 形成消息列表

- 附加摘要｜nanobot/agent/context.py:134-141:136｜tests/agent/test_context_builder.py:312-322:315｜有有效的归档摘要时，将其作为系统提示的最后一节，再用分隔符连接各部分。占位符 (nothing) 会被跳过。此处的摘要与下面的历史消息是两种不同输入。
- 排列历史｜nanobot/agent/context.py:289-296:291｜nanobot/agent/context.py:304-307:306｜系统消息排在最前面，然后按顺序展开 history。当前输入为空值 None 时提前返回。存在新输入时，单独构建并追加当前消息，保持本轮边界。
- 处理媒体｜nanobot/agent/context.py:358-368:366｜nanobot/agent/context.py:369-379:378｜没有有效图片时，用户内容直接返回文本。存在有效图片时，构建图片内容块，随后追加非空文本。编写自定义模型适配器时要兼容这两种内容形态。
- 追加上下文｜nanobot/agent/context.py:334-344:343｜tests/agent/test_context_builder.py:428-435:435｜普通用户消息可以带上运行时信息和显式引用的技能。测试确认原始请求排在附加信息前面，来源记录在内部元数据中。到这里，构建出的列表可以交给运行器继续处理。

## 动手验证

运行上下文构建测试。重点查看 selected_project_supplies_only_agents_file、resident_memory_keeps_navigation_without_loading_wiki_pages 和 explicit_runtime_context_blocks_are_appended，分别核对文件来源、记忆范围和本轮信息顺序。

```bash
python -m pytest -q tests/agent/test_context_builder.py
```

<details>
<summary>当前项目有自己的 USER.md，会覆盖助手的偏好吗？</summary>

依据第 5 步的加载规则，切换项目会改变 AGENTS.md 的读取目录。开启记忆时 USER.md 仍取自助手工作区。关闭记忆时这条加载路径会跳过 USER.md。

</details>

<details>
<summary>历史有一问一答，又收到一条纯文本请求，初次构建得到几条消息？</summary>

假设只含这两条历史且未进一步压缩，得到四条，顺序为 system、user、assistant、user。归档摘要若存在，会加入 system 内容，消息数量保持不变。

</details>
