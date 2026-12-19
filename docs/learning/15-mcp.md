# 第十五课 · 用 MCP 接入本地只读服务

代码统计结果要给多个客户端共用，怎样把查询能力放进独立进程？本课让 nanobot 通过 MCP 的标准输入输出通道（stdio）查询一份统计快照，观察工具发现、参数校验和连接回收。整个实验无需模型、网络端口或个人配置。

## 设计只读查询

- 准备快照｜docs/learning/labs/lesson15.py:48-54:53｜nanobot/config/schema.py:413-419:418｜先用固定数据模拟代码统计的结果。父进程在临时目录写入 stats.json，文件数为 2，物理行数为 4。稍后把这个目录交给服务作为 cwd，让它能用相对路径找到快照。
- 定义参数｜docs/learning/labs/mcp_server.py:9-16:13｜nanobot/agent/tools/mcp.py:713-719:716｜FastMCP 从函数签名生成工具定义。Literal 把 metric 的取值限制为 files 或 lines，调用方无需提供文件路径。nanobot 保留服务端提供的原始输入规则，后面用它检查参数。
- 保持只读｜docs/learning/labs/mcp_server.py:12-16:15｜nanobot/agent/tools/mcp.py:720-730:728｜处理函数只读取固定快照并返回选定数值。readOnlyHint 是服务对行为的声明，nanobot 在判断连接故障后能否重放请求时会参考它。真正的只读行为取决于实现，声明和工作目录都无法隔离任意脚本。
- 启动服务｜docs/learning/labs/mcp_server.py:19-20:20｜nanobot/agent/tools/mcp.py:1046-1052:1052｜服务子进程用标准输入接收请求，标准输出发送协议消息。nanobot 的 stdio_client 启动子进程并取得读写通道。如果要在服务端调试，把日志写到标准错误，避免普通文本混入协议流。

## 让 nanobot 发现工具

- 配置进程｜docs/learning/labs/lesson15.py:14-20:17｜nanobot/config/schema.py:410-418:415｜客户端用当前 Python 解释器执行同目录下的可信脚本。绝对脚本路径让启动位置和数据目录相互独立。-I 启用 Python 的隔离模式，减少环境变量和导入路径的影响。它不能限制进程的系统权限。
- 建立会话｜docs/learning/labs/lesson15.py:21-27:25｜nanobot/agent/tools/mcp.py:1115-1123:1117｜MCPProvider 和调用方共享一个 ToolRegistry。连接时 nanobot 建立 ClientSession，先初始化，再向支持工具的服务请求列表。检查 connected_server_names 可以区分连接失败与后续注册失败。
- 筛选工具｜docs/learning/labs/lesson15.py:16-20:19｜nanobot/agent/tools/mcp.py:1133-1145:1143｜本课显式允许 read_metric。连接成功后，nanobot 仍会按 enabled_tools 筛选，允许原始名称或包装后的名称。这样即使服务以后新增工具，当前客户端也只注册选中的查询能力。
- 核对名称｜docs/learning/labs/lesson15.py:23-30:28｜nanobot/agent/tools/mcp.py:1139-1154:1153｜服务键 metrics 和工具名 read_metric 组成 mcp_metrics_read_metric。客户端确认空注册表中恰好新增了这一项。若服务显示已连接却找不到工具，先比较允许列表、服务键与实际注册名。

## 查询并验证边界

- 发起查询｜docs/learning/labs/lesson15.py:32-36:32｜nanobot/agent/tools/mcp.py:748-760:750｜调用方通过注册名连续查询两个指标，包装器把原始名称 read_metric 和参数交给 session.call_tool。对照返回值，工具返回的是文本，所以这里比较字符串 2 和 4。
- 拒绝错误｜docs/learning/labs/lesson15.py:38-41:39｜nanobot/agent/tools/registry.py:151-157:152｜第三次传入 bytes，违反服务声明的参数规则。注册表在准备调用时返回参数错误。三次 registry.execute 只有前两次真正发出工具调用，错误结果也要核对具体原因。
- 释放连接｜docs/learning/labs/lesson15.py:42-45:43｜nanobot/agent/tools/mcp.py:1694-1703:1702｜即使前面的校验失败，finally 也会调用 aclose。它清理连接状态、注销工具并关闭传输。成功路径还会检查工具和连接是否残留，最后逐字节比较快照，再由父进程清理临时目录。

## 动手验证

从仓库根目录使用已安装项目依赖的 Python 执行。先猜一猜，三次查询中有几次会到达子进程？

```bash
python docs/learning/run.py 15
```

**预期结果**　除了连接日志，应看到以下四行。快照是实验准备的固定输入，不代表当前仓库的实际大小。

```text
已连接并注册 mcp_metrics_read_metric
只读查询得到 2 个 Python 文件，共 4 行
参数校验已拒绝 bytes
快照内容未变，服务连接已关闭，工具已注销
```

**变式**　将客户端的 `enabled_tools=["read_metric"]` 改成 `enabled_tools=["missing"]` 后重跑。观察服务连接成功、工具列表为空，随后触发「注册结果不符」。再改为 `["mcp_metrics_read_metric"]`，验证包装名也能通过筛选。实验结束后恢复原始允许列表。

<details>
<summary>为什么参数错误能在客户端被拒绝？</summary>

初始化后，服务将工具的输入规则交给 nanobot。注册表先调用包装器的参数校验，发现 bytes 不在允许值中，提前返回错误。因此只有 files 和 lines 两次查询需要发给子进程。

</details>

<details>
<summary>与进程内的 Python 工具相比，什么时候值得引入 MCP？</summary>

只有一个调用方时，进程内工具可以直接复用现有注册表和权限检查，调试路径较短。多个客户端需要共享同一查询逻辑时，MCP 可以统一发现和调用方式，代价是要另外维护服务依赖、进程权限、协议日志与连接生命周期。接入前应审查服务脚本及其运行权限。

</details>
