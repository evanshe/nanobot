# 第十六课 · 设计 Git 助手的查询接口

用户问「我在哪个分支，今天提交了什么，还有哪些改动？」先用三份模拟状态约定答案必须包含的事实。第十七课再让 Git 填充这些字段。今天不需要真实仓库、模型或密钥。

## 定义返回值

- 选择证据｜docs/learning/labs/lesson16.py:7-10:8｜nanobot/utils/gitstore.py:39-49:42｜先读 nanobot 记忆仓库使用的 CommitInfo。它保留短哈希、消息和时间。本课为项目日报保留完整提交标识 sha、带时区的提交时间 time 和标题 subject，生成报告时再缩短哈希。
- 分清位置｜docs/learning/labs/lesson16.py:13-19:15｜nanobot/utils/gitstore.py:350-358:353｜branch 记录分支名，head 记录当前提交的完整标识。新仓库有分支名但可能还没有提交。分离 HEAD 时有当前提交，但没有当前分支名。两种缺失各用一个独立字段表达。
- 划分状态｜docs/learning/labs/lesson16.py:15-19:17｜docs/learning/labs/lesson16.py:53-57:56｜staged 记录相对 HEAD 已放进暂存区的改动，unstaged 记录已跟踪文件相对暂存区的变化，untracked 列出未跟踪路径。暂存 notes.md 后再编辑一次，它就会同时出现在前两类中。

## 检查字段关系

- 限制条数｜docs/learning/labs/lesson16.py:22-28:23｜docs/learning/labs/lesson16.py:27-31:30｜本课约定 limit 为 1 到 100 的整数，传入 True 也会被拒绝。第一次检查阻止无效的查询参数，第二次检查结果条数。这个上限只约束提交记录，不限制文件列表长度。
- 核对首条｜docs/learning/labs/lesson16.py:32-36:35｜docs/learning/labs/lesson16.py:44-49:49｜约定查询从当前提交开始，第一条记录的 sha 必须等于 head。对于尚无提交的分支，允许 head 为空，要求有分支名且 commits 为空。关联代码给出了最小可用样本。
- 验证时间｜docs/learning/labs/lesson16.py:36-41:38｜nanobot/utils/gitstore.py:363-373:365｜日报按指定时区划分自然日。实验要求时间字符串能解析出 UTC 偏移，例如 +08:00，便于转换到其他时区。对照记忆仓库的本地显示时间，想一想丢掉偏移后还能否还原同一时刻。
- 排除矛盾｜docs/learning/labs/lesson16.py:37-41:40｜docs/learning/labs/lesson16.py:55-59:57｜把两类已跟踪路径合并后，与未跟踪路径求交集。有交集意味着同一条记录被归到互斥类别。这里只检查选定的业务规则，TypedDict 帮助静态检查，外部输入仍需完整的运行时校验。

## 用样本验收

- 模拟提交｜docs/learning/labs/lesson16.py:49-57:53｜docs/learning/labs/lesson16.py:13-19:16｜从空仓库样本加入一条模拟提交，记录时间与标题，再把 head 指向它。连续 40 个字母 a 仅充当固定样本值。后续查询会用 Git 实际给出的标识，避免假定所有仓库标识长度一致。
- 验证传输｜docs/learning/labs/lesson16.py:57-63:61｜docs/learning/labs/lesson16.py:13-19:14｜将分支改为 None 模拟分离 HEAD。把整个结果编码为 JSON，再解码并比较。观察打印结果里的 null 和中文标题，确认后续报告模块可以区分缺失值与普通字符串。
- 注入反例｜docs/learning/labs/lesson16.py:64-69:65｜docs/learning/labs/lesson16.py:32-36:36｜保留提交列表，只替换 head。校验器应抛出首条提交不匹配的错误。若它接受了错误样本，测试会主动失败，防止助手把别的提交当成当前位置。

## 动手验证

在仓库根目录运行。先预测 notes.md 会在哪几个列表出现。

```bash
python docs/learning/run.py 16
```

**预期结果**　空仓库、普通分支与分离 HEAD 均通过校验。打印的 JSON 中 branch 为 null，notes.md 同时出现在 staged 和 unstaged。最后出现「已拦截错误样本」并提示首条提交必须对应 HEAD。

**变式**　在实验副本中将演示时间末尾的 +08:00 删除。再次执行会在第一条提交的时间校验处失败。恢复时区后，再把 notes.md 加入 untracked，观察独立的路径冲突错误。

<details>
<summary>为什么不能用一条「当前分支为空」判断仓库还没提交？</summary>

分离 HEAD 同样没有当前分支名，却仍指向一个有效提交。先看 head，再看 branch，才能分别说明版本位置和分支归属。

</details>

<details>
<summary>只有标题相同的两条记录能否合并成一条？</summary>

不能。不同提交可能共用标题。比较完整的 sha，在需要简短显示时再截取前缀。

</details>
