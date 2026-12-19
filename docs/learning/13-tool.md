# 第十三课 · 注册自己的 Python 统计工具

把第十二课的 count_python 函数接入 nanobot 的 ToolRegistry。程序在临时工作区创建样例文件，直接向注册表发出请求，无需模型或密钥。先预测三个文件中有几个会被计入。

## 定义工具

- 绑定工作区｜docs/learning/labs/lesson13.py:12-21:17｜nanobot/agent/tools/base.py:75-82:80｜工具继承 Tool。实验程序创建实例时绑定工作区，调用者只需要记住工具名 count_python。Python 函数和对外工具恰好同名，前者接收目录，后者从实例读取目录。
- 约束参数｜docs/learning/labs/lesson13.py:23-29:29｜nanobot/agent/tools/base.py:150-159:157｜描述告诉模型此工具统计什么。properties 为空且 additionalProperties 为 false，两者合用才会拒绝额外字段。调用时传空对象即可。关联代码展示注册表向外提供的函数定义格式。
- 声明只读｜docs/learning/labs/lesson13.py:31-37:33｜nanobot/agent/tools/base.py:96-104:104｜计数过程只读文件。框架用 read_only 与 exclusive 判断工具能否与其他安全工具并行。只读标记影响调度，实际读取范围仍由第十二课使用的文件访问接口控制。

## 接入注册表

- 异步适配｜docs/learning/labs/lesson13.py:35-40:37｜nanobot/agent/tools/base.py:132-139:133｜工具入口需要支持 await。把同步的目录扫描交给 asyncio.to_thread，可以在等待磁盘操作时让事件循环处理其他任务。返回成功时，将两个计数编码为 JSON 文本。
- 标记错误｜docs/learning/labs/lesson13.py:35-40:39｜nanobot/agent/tools/base.py:64-72:72｜遇到 OSError 时，工具返回简短提示和 workspace_read 错误码。ToolResult 既能作为字符串传递，又保留错误状态。后面可以依据状态区分读取失败和统计结果为零。
- 注册实例｜docs/learning/labs/lesson13.py:43-46:45｜nanobot/agent/tools/registry.py:36-43:42｜实验新建一个局部注册表，把绑定了临时目录的实例交给 register。框架按名称保存工具，并清空旧定义缓存。这个局部实验结束后，常驻网关中的工具列表保持原样。

## 验证一次调用

- 构造样本｜docs/learning/labs/lesson13.py:65-71:69｜nanobot/agent/tools/registry.py:197-205:199｜入口在临时目录写入两个 Python 文件和一个文本文件。第二个 Python 文件包含注释和赋值，共两行。先算出预期结果，稍后调用注册表时就能同时检验后缀过滤和物理行计数。
- 检查定义｜docs/learning/labs/lesson13.py:49-56:51｜nanobot/agent/tools/registry.py:103-112:104｜get_definitions 首次调用时由工具生成定义。实验核对数量、名称和额外参数限制。工具能被列出，只能证明注册和定义生成成功，还需真正执行一次。
- 发出请求｜docs/learning/labs/lesson13.py:58-62:58｜nanobot/agent/tools/registry.py:197-206:205｜注册表根据名称找到实例，通过 prepare_call 检查参数后，把空字典展开并等待工具执行。这里走的是 ToolRegistry.execute 公开入口，整个实验不需要启动 AgentRunner。
- 核对输出｜docs/learning/labs/lesson13.py:58-62:61｜nanobot/agent/tools/registry.py:206-213:211｜先检查错误状态，再把成功结果解析成字典。断言同时比较 files 和 lines，能发现遗漏文件、错误计入文本文件或漏掉注释行等问题。第十四课会沿另一条路径检查失败结果。

## 动手验证

在仓库根目录、已安装项目依赖的 Python 环境中运行。

```bash
python docs/learning/run.py 13
```

预期先显示「已注册工具 count_python」，再显示「统计成功，共 2 个 Python 文件，3 行」。临时目录会自动清理。

**变式**　将样例中的 notes.txt 改成 notes.py，先观察原来的断言如何报告差异，再把预期改成 3 个文件、4 行。完成后恢复这两处改动。

<details>
<summary>如果只保留空的 properties，仍然能拒绝 path 参数吗？</summary>

JSON Schema 默认允许额外属性。显式设置 additionalProperties 为 false 可让注册表在执行前拒绝多余参数。第十四课将用调用记录验证这一点。

</details>

<details>
<summary>怎样判断故障发生在注册阶段还是扫描阶段？</summary>

先核对 get_definitions 返回的名称与参数。再检查调用结果的错误状态及错误码。workspace_read 表示已经进入扫描路径并遇到文件系统相关错误。

</details>
