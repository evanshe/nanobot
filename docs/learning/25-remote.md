# 第二十五课 · 接入真实模型，离线验证调用链

把同一个 Git 工具接到支持工具调用的 OpenAI Chat Completions 兼容服务。实验中只替换网络连接，保留实际运行循环、请求编码和响应解析。先验证一次查询如何跨越两次模型请求，再检查服务要求跳转时密钥会不会被转发。

## 把模型接到循环

- 切换实现｜docs/learning/labs/lesson25.py:17-21:19｜docs/learning/labs/mybot/remote.py:38-43:40｜RemoteProvider 接收完整的模型地址、模型名、密钥和超时时间。示例使用保留域名 model.invalid 与占位密钥。真实地址要包含服务的完整请求路径，不能只填写域名。
- 限定传输｜docs/learning/labs/mybot/remote.py:44-53:47｜docs/learning/labs/mybot/remote.py:58-61:60｜远程服务走 HTTPS，只有本机回环地址可以使用明文 HTTP。localhost 在此映射为 127.0.0.1。主机与端口决定连接对象，路径和可选的查询参数决定请求目标。密钥单独传入，避免出现在网址中。
- 固定响应｜docs/learning/labs/lesson25.py:28-34:29｜docs/learning/labs/lesson25.py:10-14:13｜用 patch 替换 HTTPSConnection，让前两次请求依次拿到工具请求和最终文本。第三个响应留给独立的跳转实验。响应仍以字节形式交给解析器，整个过程无需联网。

## 跟踪两次请求

- 检查首包｜docs/learning/labs/mybot/remote.py:63-69:67｜docs/learning/labs/lesson25.py:39-42:42｜将会话消息、模型名和可用工具编码成 UTF-8 JSON。stream 为假，表示一次读取完整答复。对照模拟连接记录，核对 POST 路径、认证头以及首轮提供给模型的工具定义。
- 解析请求｜docs/learning/labs/lesson25.py:21-27:25｜docs/learning/labs/mybot/remote.py:21-30:25｜模型请求 git_snapshot，调用标识为 git_1。外层 JSON 解码后，function.arguments 仍是字符串，还需解码一次。只有对象类型的参数可以装入 Call，工具是否允许执行还要经过注册表检查。
- 核对回填｜docs/learning/labs/lesson25.py:43-47:44｜docs/learning/labs/mybot/loop.py:43-47:47｜运行循环调用本地工具，把查询结果写成一条 role 为 tool 的消息。第二次请求的最后一条消息必须同时包含 git_1 和分支数据。单看最终答复无法验证这条信息是否传回模型。
- 结束对话｜docs/learning/labs/mybot/remote.py:30-35:33｜docs/learning/labs/lesson25.py:32-37:35｜第二个响应给出文本，无后续工具调用。适配器产生 Reply，循环返回 completed。实验同时检查请求数、执行数和答复，避免仅凭一句预设文本误判工具已经执行。

## 处理错误与凭据

- 拒绝跳转｜docs/learning/labs/mybot/remote.py:70-76:74｜docs/learning/labs/lesson25.py:49-54:52｜另发一次测试请求，服务返回 HTTP 307。客户端只处理本次响应，遇到非 200 状态直接报错。错误信息只报告状态码，避免打印服务可能回显的认证信息。
- 核对去向｜docs/learning/labs/lesson25.py:55-57:56｜docs/learning/labs/mybot/remote.py:68-73:71｜两次正常请求与一次跳转测试共建立三次连接。核对所有连接的目标主机，确认没有访问新地址。closing 确保发生异常时同样关闭连接。
- 诊断失败｜docs/learning/labs/mybot/remote.py:74-78:78｜docs/learning/labs/mybot/remote.py:12-19:16｜收到 HTTP 状态码时先检查接口路径和认证配置。没有收到响应时检查证书、网络与超时时间。若 HTTP 成功却返回截断标志或无效内容，解析器拒绝把残缺结果交给循环。

## 动手验证

在仓库根目录执行。标准库模拟了网络和分支数据，实验不会读取真实密钥或查询当前仓库。

```bash
python docs/learning/run.py 25
```

**预期结果**　正常对话有两次模型请求、一次工具执行。第三次请求单独验证跳转保护。

```text
当前分支为 main。模拟模型请求 2 次，工具执行 1 次。
第二次请求已携带 git_1 的分支查询结果。
已拒绝 HTTP 307，未向跳转地址发送请求。
```

**变式练习**　把模拟响应中 arguments 的值从字符串 `"{}"` 改为 `"[]"`。再次运行，预期收到无效工具请求的 ValueError，工具尚未执行。恢复原值后重跑。

**可选的真实接入**　在第 29 课的命令行入口启用 `--remote`，用环境变量 `MYBOT_ENDPOINT`、`MYBOT_MODEL` 和 `MYBOT_API_KEY` 分别提供完整 Chat Completions 地址、模型名与密钥。确保服务支持工具调用。只选用允许发送给该服务的测试仓库，远端会收到提问、相应会话历史和工具返回的 Git 数据。密钥不要写入地址、代码或学习笔记。真实调用可能计费，结果和次数取决于模型。默认实验无法验证真实账户权限、延迟或模型质量。

<details>
<summary>实验中三次 POST 为什么只算两次模型请求？</summary>

前两次属于同一次 run。它们依次请求工具和总结结果。最后一次直接调用 complete 检查 307，发生在 run 返回以后，因此不会计入该轮 Result.requests。

</details>

<details>
<summary>如果服务把旧地址重定向到新地址，怎样继续？</summary>

先从可信的服务文档核实新的完整端点，确认该服务有权接收凭据和会话数据，再更新配置。保持自动跳转关闭，避免把认证头和请求正文转发给未经核实的地址。

</details>
