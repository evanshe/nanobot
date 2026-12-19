# 第二十一课 · 设计自己的 Agent 接口

从一项能核对次数的操作开始设计 MyBot。模型可以请求读取状态，注册表决定能否执行，工具只读取程序指定的临时文件。先画出各模块传递的数据，再用三次请求验证边界。

## 划分运行职责

- 拆开一次请求｜docs/learning/labs/mybot/core.py:8-12:10｜docs/learning/labs/lesson21.py:28-32:28｜Call 保存调用 ID、工具名和参数。示例中 status_1 指向这一次请求，read_status 指向可复用的工具。即使两次都读相同文件，运行循环也需要把结果配回各自的请求。
- 区分两种回复｜docs/learning/labs/mybot/core.py:15-18:18｜docs/learning/labs/mybot/core.py:21-27:26｜Reply 描述模型一次返回的文字与调用列表，default_factory 让不同回复各自拥有列表。Result 描述整轮运行的停止原因、消息和计数。一次模型请求可以提出多个调用，两个计数要分开记录。
- 确定依赖方向｜docs/learning/labs/mybot/core.py:30-33:31｜docs/learning/labs/mybot/core.py:36-40:40｜入口负责组装各模块。运行循环把消息与工具说明传给 Provider.complete，再把模型请求交给注册表。工具函数只负责返回字符串。会话存储接收完成的消息列表，无需了解模型连接或文件路径。

## 描述能力

- 绑定读取目标｜docs/learning/labs/lesson21.py:10-19:19｜docs/learning/labs/mybot/core.py:36-40:40｜实验在临时目录写入状态文件。内部函数记住 note 这个路径，调用时无需传参。reads 每次进入函数时加一，可以观察后面的非法请求是否真的触发了工具。
- 按名称注册｜docs/learning/labs/mybot/core.py:43-47:46｜docs/learning/labs/lesson21.py:21-24:22｜注册表用名称查找工具。若两个工具重名，构造字典后键的数量会少于工具数量。此时立即报错，避免一个实现悄悄替换另一个。
- 导出工具说明｜docs/learning/labs/mybot/core.py:49-60:56｜docs/learning/labs/lesson21.py:23-26:26｜模型看到的是可序列化的函数说明。空 properties 配合 additionalProperties 为假，表示参数对象应为空。实验检查说明里没有临时目录，并确认到此为止读取次数为零。

## 验证执行边界

- 执行合法调用｜docs/learning/labs/lesson21.py:28-32:30｜docs/learning/labs/mybot/core.py:62-67:67｜手工构造一次模型回复，先观察 reads 仍为零。传入合法调用后，注册表调用对应函数，读取次数变成一，返回「准备就绪」。下一课会用模拟模型产生这个请求。
- 拒绝未知工具｜docs/learning/labs/mybot/core.py:62-67:63｜docs/learning/labs/lesson21.py:34-41:35｜未知名称没有对应的执行函数。注册表在查找之前检查名称类型和成员关系，向调用方报告 ValueError。实验会捕获这个异常并打印原因。
- 拒绝额外参数｜docs/learning/labs/mybot/core.py:62-67:65｜docs/learning/labs/lesson21.py:34-45:44｜第二个非法调用使用了合法名称，却试图指定另一个文件。注册表在运行时独立检查参数。最后的 reads 仍为一，证明两个被拒绝的请求都没有进入工具函数。

## 动手验证

在仓库根目录执行实验。只使用 Python 标准库，结束后自动清理临时文件。

```bash
python docs/learning/run.py 21
```

**通过标准**　第一条调用返回「准备就绪」。另外两次依次显示「未知工具」和「工具只接受空参数对象」。最后看到「合法请求 1 次，拒绝 2 次，实际读取 1 次」。

**变式**　在仓库根目录启动 Python，尝试注册同名工具。预期构造注册表时就报告名称重复，两项工具都不会执行。

```python
from docs.learning.labs.mybot.core import Registry, Tool

a = Tool("status", "状态甲", lambda: "甲")
b = Tool("status", "状态乙", lambda: "乙")
try:
    Registry([a, b])
except ValueError as error:
    print(error)
```

<details>
<summary>工具说明已经禁止额外参数，为什么仍要在执行前再检查？</summary>

模型、测试代码或其他调用者都可以直接构造 Call。第 9 步验证了即使调用者忽略工具说明，执行函数仍不会收到自选路径。

</details>

<details>
<summary>如果以后换成远程模型，读取状态的工具要修改吗？</summary>

只要新适配器符合 Provider 接口并将远程响应转换成 Reply 和 Call，现有工具及其注册表就可以复用。第 25 课将验证这条设计边界。

</details>
