# 第二十四课 · 用 SQLite 隔离并保存会话

按 A、B、A 的顺序提出三个问题，再重新打开数据库。目标是让 A 只回忆自己的两条输入，让 B 只回忆自己的那一条，并验证每次工具请求都能找到对应结果。

## 定义会话存储

- 单独放置数据｜docs/learning/labs/lesson24.py:14-20:16｜docs/learning/labs/mybot/store.py:14-21:17｜将聊天数据库放在临时工作树之外，避免 Git 查询把自己的数据库当成未跟踪文件。Store 初始化时创建缺失的父目录，随后打开 SQLite 文件。
- 设计主键｜docs/learning/labs/mybot/store.py:15-22:21｜docs/learning/labs/lesson24.py:20-24:22｜每个会话名对应一行，transcript 存放整份对话的 JSON 文本。第三次提问复用 A，读写的是第一轮使用的记录。会话名用于区分数据，不能替代多用户系统中的身份验证。
- 读取新会话｜docs/learning/labs/mybot/store.py:24-30:28｜docs/learning/labs/lesson24.py:16-20:20｜查询时用占位符绑定会话名。找不到指定行便返回空列表。首次读取 A 和 B 的结果相同，但接下来写入时两个键会各自保留一份记录。

## 交错写入三轮对话

- 每轮先读｜docs/learning/labs/lesson24.py:22-27:23｜docs/learning/labs/mybot/loop.py:13-18:15｜每次提问按键加载历史。第三次选择 A 时，读取 A 第一次提问的四条消息。循环在副本上追加新内容，原列表仍与数据库中已提交的状态一致。
- 选择保存时机｜docs/learning/labs/lesson24.py:23-28:27｜docs/learning/labs/mybot/loop.py:22-26:26｜实验先断言本轮正常完成，再保存 result.messages。它已经包含原历史，若把它再次拼接到 history，就会重复旧消息。实际运行时由第二十七课的调用方处理未完成分支。
- 写入快照｜docs/learning/labs/mybot/store.py:32-40:38｜docs/learning/labs/lesson24.py:22-28:25｜先将整份消息列表序列化，再在数据库事务内插入或更新当前键。A 第二轮更新 A 的快照，B 保持原样。一次写入有事务保护，但分开的读取和写入无法防止同一键的并发覆盖，本例按顺序处理。
- 保留工具关联｜docs/learning/labs/lesson24.py:30-35:34｜docs/learning/labs/mybot/loop.py:43-47:47｜把请求、工具结果和最终回复一起存储。重新读取后，拿第一条工具请求的编号和紧随其后的工具消息比较。这个断言能发现只保存可见聊天文本而丢失工具消息的问题。

## 重开数据库核对

- 验证条数｜docs/learning/labs/lesson24.py:30-34:33｜docs/learning/labs/mybot/store.py:24-30:30｜新建 Store 重新打开同一文件。按本实验每轮四条消息计算，A 有 8 条，B 有 4 条。条数可以发现丢失或重复，仍需对照具体内容排查会话混淆。
- 核对内容｜docs/learning/labs/lesson24.py:31-37:36｜docs/learning/labs/mybot/offline.py:15-20:19｜离线模型收到 history 后，跳过最后这条提问，只返回此前的用户消息。A 应按顺序看到「查分支」「查提交」，B 只看到「查工作树」。本次回忆无需查询 Git，也没有再次保存。
- 修改副本｜docs/learning/labs/lesson24.py:39-42:40｜docs/learning/labs/mybot/store.py:26-30:30｜把 A 第一条内容改为「未保存」，随后再次 load。每次读取都会解析数据库中的 JSON，修改上次取出的列表不会影响已保存的快照。实验结束时临时数据库自动清理。

## 动手验证

从仓库根目录执行，使用 Python 标准库中的 SQLite 和本地 Git。数据库以明文保存消息，实验只写入样例数据。

```bash
python docs/learning/run.py 24
```

预期看到 A、B、A 三轮保存成功。重新打开数据库后，A 显示「查分支」「查提交」，B 显示「查工作树」。修改读取副本后，再次查询仍能找到原文。

**变式练习**　再为 B 增加一次「查最近提交」，并修改预期文本和条数。先预测 A 是否变化，再运行核对。练习结束后恢复样例。

<details>
<summary>同一工作树中的两次会话得到相同分支名，能证明会话混淆吗？</summary>

不能。两个会话都查询同一个仓库，分支名自然可能相同。更有效的核对方式是给不同会话发送不同问题，再比较历史用户消息。

</details>

<details>
<summary>为什么重新打开数据库后能恢复，重新执行整个实验却又从空记录开始？</summary>

实验内部的两次打开共用相同文件路径。退出临时目录后文件被清理。实际部署要选择持久路径，同时保护数据库文件和所在目录的访问权限。

</details>
