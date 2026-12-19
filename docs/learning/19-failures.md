# 第十九课 · 验证 Git 助手的异常处理

用真实临时仓库区分空结果与查询失败，再模拟权限不足并检查分离 HEAD。最后把一条带命令口吻的标题交给离线日报函数，验证展示内容没有改变工作区。

## 区分空结果与失败

- 建立错误约定｜docs/learning/labs/lesson19.py:12-22:15｜nanobot/utils/gitstore.py:27-37:27｜查询层抛出具体异常，展示层将可识别的问题转成状态码和中文建议。对照内置 GitStore 的错误类型。两者都保留原因差异，便于调用方判断下一步。
- 对比目录状态｜docs/learning/labs/lesson19.py:37-42:40｜nanobot/execution/files.py:601-609:606｜先对现有普通目录查询，再指向尚未创建的子目录。前者返回 not_repo，后者返回 missing。两者都缺少有效的 Git 快照，不能生成一份写着零提交的日报。
- 验证空仓库｜docs/learning/labs/lesson19.py:42-47:44｜nanobot/utils/gitstore.py:518-525:523｜在刚才的临时目录执行 git init，尚无提交时 HEAD 指向的分支还没有提交对象。此时查询成功，head 为空，commits 是空列表。只有这时才能在本例中正常报告“无提交”。

## 测试输入与授权

- 请求非法条数｜docs/learning/labs/lesson19.py:49-53:50｜nanobot/agent/tools/registry.py:151-157:152｜第十六课限定查询数量为 1 到 100。传入 0 触发 invalid_query。关联代码展示 nanobot 工具注册表怎样在执行前检查参数。本实验直接调用查询函数，因此查询层本身也要校验。
- 报告未知时区｜docs/learning/labs/lesson19.py:24-27:26｜nanobot/config/schema.py:237-246:244｜Mars/Unknown 是刻意构造的未知时区名。查询可以成功，日报阶段仍可能失败。单独捕获 ZoneInfoNotFoundError 让用户知道应该更正时区，无需重建仓库。
- 模拟拒绝访问｜docs/learning/labs/lesson19.py:49-53:52｜tests/tools/test_sandbox_launcher_compat.py:184-194:187｜在 with 范围内让路径解析抛出 PermissionError。这样即使当前账号有较高权限，也能验证 denied 分支。关联测试同样人为触发权限错误。此法验证错误处理，不检验操作系统实际的访问控制。
- 检查错误文本｜docs/learning/labs/lesson19.py:30-34:33｜tests/tools/test_sandbox_launcher_compat.py:189-194:194｜将临时绝对路径放在模拟异常里，再断言用户提示中没有该路径，也没有“无提交”。状态码和可见文本分开检查，防止状态正确但展示内容误导用户。

## 验证特殊状态

- 构造分离状态｜docs/learning/labs/lesson19.py:55-58:56｜tests/scripts/test_release_plan.py:44-52:48｜只在演示临时仓库中让 HEAD 直接指向当前提交。保留原来的三类改动，比较前后快照，预期只有 branch 变成空值。关联测试也用分离 HEAD 构造发布历史。
- 核对提交身份｜docs/learning/labs/lesson19.py:57-61:60｜tests/test_build_info.py:13-19:18｜分离 HEAD 有可核查的提交，日报应显示“分离 HEAD”和原短哈希。空仓库恰好相反，有计划使用的分支名，却还没有提交。不要只依据分支名判断查询是否成功。
- 处理指令式标题｜docs/learning/labs/lesson19.py:63-68:66｜nanobot/agent/tools/web.py:125-132:131｜在快照副本里加入要求输出“测试通过”的标题。离线函数用引号展示它，仍提示缺少测试和发布证据。再次查询确认仓库状态未变。关联代码给外部文本附加来源标识。本实验只覆盖确定性模板的行为，真实模型还要单独评估。

## 动手验证

在项目根目录运行。脚本只在自动清理的临时目录初始化仓库和切换 HEAD，不改变课程仓库所在分支。

```bash
python docs/learning/run.py 19
```

**预期**　看到 not_repo、missing、invalid_query、invalid_zone、denied 五种错误提示。空仓库和分离 HEAD 均能正常生成日报，指令式标题作为原文展示，最后显示第 19 课通过。

**变式**　把非法上限从 0 改成 101，仍应得到 invalid_query。若改成 1，查询合法，原有“应当失败”的断言会报错。将值改回 0 后重新运行。

<details>
<summary>自测一 · 权限不足时返回空列表有什么后果？</summary>

上层会把未能读取误报成没有提交。这样会产生不可信的日报，也掩盖了需要处理的权限问题。应保留 denied 状态，先解决授权再查询。

</details>

<details>
<summary>自测二 · 为什么要同时比较 HEAD、分支和三个文件列表？</summary>

分离 HEAD 会改变分支归属。本例只切到原提交，所以还要核对提交身份和工作区内容保持不变。单看分支为空无法识别意外切到了其他提交的错误。

</details>
