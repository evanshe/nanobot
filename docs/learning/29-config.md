# 第二十九课 · 配置、部署与版本管理

把独立 Git 助手装配成单次命令。先验证版本号，再用模拟配置证明默认离线运行，最后观察配置不完整时程序如何在发出请求前停止。实验无需真实密钥。

## 建立命令入口

- 识别版本｜docs/learning/labs/mybot/__main__.py:1-4:4｜docs/learning/labs/mybot/__init__.py:1-3:3｜从包含 labs 的目录运行 python -m labs.mybot。解释器执行包入口，将 main 的返回值作为进程退出码。包内的 0.2.0 属于 MyBot，升级它不会修改上游 nanobot 的版本。
- 检查命令｜docs/learning/labs/mybot/cli.py:19-24:21｜docs/learning/labs/lesson29.py:14-22:21｜用 --version 检查当前启动的代码。argparse 打印版本后立即退出，因此可以在填写仓库、数据库和问题之前验证部署。实验捕获退出信号，要求状态为零，输出与包内版本相符。
- 选择工作区｜docs/learning/labs/mybot/cli.py:47-52:50｜docs/learning/labs/mybot/git_tool.py:9-18:14｜传入可信工作树的根目录。程序先解析路径并检查 .git，再把路径绑定到无参数工具。模型可请求 Git 摘要，不能通过工具参数改选目录。这里只检查目录结构，部署者仍要确认仓库可信。

## 选择运行配置

- 默认离线｜docs/learning/labs/mybot/cli.py:34-40:36｜docs/learning/labs/lesson29.py:24-33:29｜即使进程里已有三个远程环境变量，缺少 --remote 时也直接使用 OfflineProvider。实验给出虚构配置并让域名解析一旦被调用就报错，随后验证离线 Git 查询成功。
- 检查缺项｜docs/learning/labs/mybot/cli.py:37-44:40｜docs/learning/labs/lesson29.py:35-41:38｜显式启用远程模式时才校验环境变量。实验只删除模型名，保留测试密钥。程序必须返回非零状态并指出 MYBOT_MODEL，错误文本不能包含测试密钥。
- 隔离会话｜docs/learning/labs/mybot/cli.py:50-56:54｜docs/learning/labs/mybot/store.py:24-30:28｜会话键由仓库绝对路径、服务范围和会话名共同组成。离线与远程使用不同范围，切换服务地址或模型也会分开读取。相同服务下若要区分不同账号，请使用单独的数据库。数据库包含明文消息和查询结果，应放在个人受保护目录。

## 运行与回退

- 控制外发｜docs/learning/labs/mybot/cli.py:22-30:25｜docs/learning/labs/mybot/git_tool.py:12-20:14｜启用 --remote 前先确认可信服务和可外发内容。模型可能收到提示、对应远程会话的历史，以及分支、提交标题与文件路径。MYBOT_ENDPOINT 应是无凭据的完整 Chat Completions 地址，密钥只通过 MYBOT_API_KEY 提供。
- 处理退出码｜docs/learning/labs/mybot/cli.py:55-64:61｜docs/learning/labs/mybot/recovery.py:8-16:12｜完成时返回 0。模型或工具预算耗尽时会给出提示并返回 1，这一轮不会覆盖已保存的对话。命令行参数错误由 argparse 处理，一般返回 2。批处理应同时检查退出码和输出。
- 规划回退｜docs/learning/labs/mybot/store.py:14-22:18｜docs/learning/labs/mybot/store.py:32-40:37｜升级前停止写入，用 SQLite 备份工具保留数据库副本，同时保留上一版代码目录。用副本在新版本验证 --version、查询和 history。若验证失败，重新选择旧目录和匹配的数据库副本，避免直接覆盖新记录。

## 动手验证

在仓库根目录运行下列命令。若使用独立实验包，进入包含 run.py 的目录后执行 python run.py 29。需要 Python 3.11 或更新版本及 Git 2.28 或更新版本。

```bash
python docs/learning/run.py 29
```

**预期结果**　显示 mybot 0.2.0 和演示仓库摘要，随后确认未指定 --remote 时走离线查询，缺少 MYBOT_MODEL 时在请求前停止。临时数据库随实验清理。

**变式**　在包含 labs 的目录运行以下命令，先核对版本和参数。将示例路径替换为可信 Git 工作树和仓库外的新数据库路径，再用同一会话运行两次。

```bash
python -m labs.mybot --version
python -m labs.mybot --help
python -m labs.mybot --repo /path/to/repo --db /path/to/private/state.db --session demo "查看仓库"
python -m labs.mybot --repo /path/to/repo --db /path/to/private/state.db --session demo history
```

如确需连接真实服务，先通过自己的凭据管理工具设置 MYBOT_ENDPOINT、MYBOT_MODEL、MYBOT_API_KEY。仅对允许外发的仓库和问题，在查询命令中显式加入 --remote。远程服务可能计费。history 是离线服务的约定，远程模型会把它当作普通消息。

<details>
<summary>换了模型后，同名会话为什么看不到原来的历史？</summary>

服务范围也参与组成会话键。恢复原有模式、服务地址、模型、仓库路径、数据库和会话名，再检查记录。密钥不参与会话键计算。

</details>

<details>
<summary>为什么建议把数据库放在仓库外？</summary>

数据库会保存用户问题和工具结果。放在工作树内可能产生额外的未跟踪文件，还可能被误提交。把状态与待查询的代码分开，便于备份和权限管理。

</details>
