# 第十七课 · 实现 Git 只读查询

把第十六课的数据约定接到 Git。用一个临时仓库构造两条提交、三类文件变化，再检查查询前后的状态。准备样本需要写入临时目录，查询本身只使用 status 和 log。

## 准备可信工作区

- 建立样本｜docs/learning/labs/lesson17.py:76-85:80｜docs/learning/labs/lesson17.py:17-22:22｜上下文管理器创建临时目录和 main 分支。两次提交都指定演示身份与带时区的日期，分别落在 1 月 1 日和 2 日。这样即使今天运行，也能在下一课按明确日期核对日报。
- 制造差异｜docs/learning/labs/lesson17.py:85-89:88｜docs/learning/labs/lesson17.py:92-99:99｜修改 notes.md 和 tasks.md，新建带空格的 draft file.md。只将 notes.md 放入暂存区。yield 把目录交给查询函数，退出上下文后临时目录自动清理。
- 固定执行方式｜docs/learning/labs/lesson17.py:17-26:24｜docs/learning/labs/lesson17.py:27-33:29｜命令和参数按列表传递，明确设置工作目录和超时，禁用可选锁以减少状态查询写回索引的机会。命令失败时区分权限不足、无效仓库和其他异常。实验只处理可信仓库，本地 Git 配置仍可能影响外部程序行为。
- 确认查询范围｜docs/learning/labs/lesson17.py:36-44:40｜docs/learning/labs/lesson16.py:22-28:23｜解析真实存在的路径并校验 limit，要求根目录中有 .git，避免误读父仓库。status 选择机器可读的第二版格式，关闭重命名识别，因此改名可能呈现为删除与新增。这个函数供本地实验调用，接入 Agent 时还需检查工作区授权。

## 解析工作树

- 识别版本｜docs/learning/labs/lesson17.py:45-53:50｜docs/learning/labs/lesson16.py:32-36:32｜按零字节分隔记录。branch.oid 给出完整提交标识，初始状态映射为 None。branch.head 给出分支名，分离时映射为 None。这样保留了上节课区分的两种状态。
- 保留文件名｜docs/learning/labs/lesson17.py:54-58:57｜docs/learning/labs/lesson17.py:86-89:86｜问号开头的未跟踪记录只去掉前两个字符。普通记录固定切分前八个空格，剩余文本完整作为路径。带空格的文件名不会被拆成多个字段，零字节分隔也能保留路径中的换行符。
- 按列归类｜docs/learning/labs/lesson17.py:56-64:61｜docs/learning/labs/lesson16.py:55-59:56｜普通记录中 X 代表暂存区，Y 代表工作树，点号表示该列无变化。使用两个独立判断允许同一路径进入两类。未合并记录有不同结构，实验明确报错，避免漏掉冲突还报告工作区干净。

## 读取历史并验收

- 从已知提交查询｜docs/learning/labs/lesson17.py:65-71:67｜nanobot/utils/gitstore.py:350-358:353｜有提交时，从刚才取得的 head 查询历史，分支即使移动也不会让首条日志指向另一个新提交。空仓库直接跳过日志。两条命令之间仍可能发生文件变化，查询没有提供事务隔离。
- 还原提交字段｜docs/learning/labs/lesson17.py:66-73:71｜docs/learning/labs/lesson16.py:7-10:9｜Git 格式中的 %H、%cI、%s 依次代表完整标识、严格 ISO 格式的提交者时间和标题。用零字节分隔字段与记录，按三项一组生成 Commit。标题是待呈现的数据，即使包含指令也不执行。
- 对照查询前后｜docs/learning/labs/lesson17.py:93-103:101｜docs/learning/labs/lesson16.py:27-36:30｜先保存第一版机器格式的文件状态，再用默认上限和 limit=1 分别查询。逐项核对三类路径、首条日志以及查询前后的状态。状态相同只证明 Git 报告的文件变化一致，不代表磁盘上每个字节都没变化。

## 动手验证

从仓库根目录运行，需安装支持 git init -b 的 Git 2.28 或更新版本。无需模型或远程仓库。

```bash
python docs/learning/run.py 17
```

**预期结果**　输出「查询前后文件状态一致，三类改动各一项」和一份 JSON。分支为 main，最新提交标题为「添加 tasks.md」，head 等于该条 sha。notes.md 已暂存，tasks.md 未暂存，draft file.md 未跟踪。

**变式**　在实验副本中，紧接着暂存 notes.md 的语句再次修改它。把预期的 unstaged 列表改为同时包含 notes.md 和 tasks.md。再次运行时，notes.md 应保留在 staged 中，同时也出现在 unstaged 中。

<details>
<summary>为什么不能直接对 Git 输出调用 split()？</summary>

默认切分会吞掉连续空白并拆散带空格的文件名。先用零字节分隔记录，再按记录类型处理前缀和字段数量，才能保留原始文件名。

</details>

<details>
<summary>返回 5 条提交，能否据此宣称日报覆盖当天所有更改？</summary>

不能。limit 限制了可见历史。需要检查时间范围与是否截断，必要时继续查询，或者明确标注报告只覆盖最近若干条提交。

</details>
