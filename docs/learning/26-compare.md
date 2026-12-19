# 第二十六课 · 用同一条 Git 请求对照两套运行器

给 mybot 和 nanobot 同一道题，要求返回当前分支、HEAD 短哈希和三类改动数量。用另一组 Git 命令独立核对答案，再比较模型请求数、工具执行数和本次循环耗时。

## 设计对照

- 固定输入｜docs/learning/labs/lesson26.py:109-111:110｜docs/learning/labs/lesson17.py:80-89:88｜只创建一次临时仓库。分支为 main，有两次提交，已暂存、未暂存和未跟踪文件各一项。两套运行器依次读取同一目录，避免样本差异影响结果。
- 建立基准｜docs/learning/labs/lesson26.py:26-35:30｜docs/learning/labs/lesson17.py:36-46:43｜两个工具都复用了第 17 课的 query。为了发现这份共享代码可能带来的共同错误，基准单独读取 branch、rev-parse 和 porcelain v1。这里的状态统计只针对普通文件样本，没有覆盖合并冲突和分离 HEAD。
- 确定指标｜docs/learning/labs/lesson26.py:15-23:19｜docs/learning/labs/mybot/core.py:21-27:26｜每次记录回答、模型请求次数、工具执行次数和毫秒数。先预测正确答案应包含哪些事实，再看实际输出。Git 基准命令产生的进程数不计入模型发起的工具调用。

## 复用模型和工具

- 运行自研版｜docs/learning/labs/lesson26.py:39-45:42｜docs/learning/labs/mybot/git_tool.py:9-18:14｜把临时目录绑定到 git_snapshot，运行同步循环。开始计时前已完成工具注册。这里的离线模型会先索要快照，再根据快照组装答案。
- 适配原框架｜docs/learning/labs/lesson26.py:65-70:68｜docs/learning/labs/mybot/offline.py:22-25:25｜适配器在异步 chat 中调用同一套 OfflineProvider 逻辑，把 Call 转成 ToolCallRequest。比较时保持模型的决策规则相同，避免把两种回答模板的差异归因于运行器。
- 装配原框架｜docs/learning/labs/lesson26.py:72-80:77｜nanobot/agent/runner.py:118-126:122｜复用第 20 课的 GitSnapshot 与历史回调，给 AgentRunSpec 传入同一条用户消息。两个循环的预算语义不同，本例只验证正常完成路径，不据此推断超限行为相同。
- 控制计时｜docs/learning/labs/lesson26.py:81-88:85｜nanobot/utils/token_encoding.py:42-46:45｜在原框架实验中暂时禁用词表预热，避免首次运行下载词表。计时包含循环内部的 Git 操作，排除了构建运行器的开销。单次样本还受进程启动、缓存和调度影响。

## 解释结果

- 记录缺项｜docs/learning/labs/lesson26.py:48-58:56｜docs/learning/labs/lesson26.py:91-98:97｜如果本机缺少原框架或其导入依赖，输出明确的跳过说明。此时只有 mybot 和 Git 基准的比较结果。真正执行循环时出现的错误仍会使实验失败。
- 验证证据｜docs/learning/labs/lesson26.py:100-106:102｜docs/learning/labs/mybot/loop.py:20-29:26｜每个实测版本都要返回完整的预期文本，并且请求模型两次、执行工具一次。第一次取快照，第二次消费结果。即使文字相同，额外执行一次工具仍会触发断言。
- 检查副作用｜docs/learning/labs/lesson26.py:91-98:95｜docs/learning/labs/lesson26.py:100-106:105｜分别在两条路径之后重新读取基准，检查回答所依赖的事实和原始文件状态记录是否改变。这能发现多出的未跟踪文件，不能证明所有文件内容逐字节未变。

## 动手验证

在仓库或实验包根目录运行。Python 3.11 以上和 Git 可完成独立验证。在安装项目开发依赖的仓库中可同时执行原框架。

```bash
python docs/learning/run.py 26
```

预期看到 main、当前 HEAD 的前八位、三类文件各一项。每个参与的运行器均显示两次请求和一次工具执行。缺少原框架时，记录「跳过」并保留自研结果。使用同一台机器连续执行三次，把每次时间和运行顺序一起记下。

变式练习：在实验副本的 compare(root) 调用前增加一行 `(root / "extra.md").write_text("示例", encoding="utf-8")`，保持与调用行相同的缩进。再次运行，预期未跟踪数量变为 2，调用次数不变。

<details>
<summary>为什么两个版本回答相同还需要 Git 基准？</summary>

两边共享查询函数和离线回答逻辑。某一处共同的统计错误可能使两份答案完全相同。独立读取另一种 Git 状态格式可发现这类错误。

</details>

<details>
<summary>可以把这一次计时直接用作选型结论吗？</summary>

不能。这里只测量一次固定离线任务。要比较实际性能，还需要控制冷启动、轮换顺序、重复采样，并纳入计划部署的工作负载。

</details>
