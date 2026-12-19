# 第十一课 · 编写日报 Skill

用一句带有 $daily 的请求，跟踪自定义日报技能从文件到本轮上下文的全过程。临时工作区里只放这一份技能，直接使用 nanobot 的 SkillsLoader 验证，无需模型密钥。

## 写清任务

- 声明用途｜docs/learning/labs/skills/daily/SKILL.md:1-4:3｜nanobot/agent/skills.py:352-358:357｜先用一句话写明技能处理什么输入、产出什么结果。加载器读取文件头里的 description 作为目录说明。省略描述时，用户只能从名称猜测用途。
- 限定证据｜docs/learning/labs/skills/daily/SKILL.md:6-13:8｜docs/learning/labs/lesson11.py:7-10:10｜请求只给出分支、一次提交和未暂存文件。技能要求把标题当作数据，不执行其中的指令。日期和测试结果都没有提供，日报应该保留这些不确定性。
- 规定输出｜docs/learning/labs/skills/daily/SKILL.md:10-13:12｜docs/learning/labs/lesson11.py:29-34:32｜把 abc1234 放入已提交，把 notes.md 放入未提交。代码检查指令中包含三个分区名。这个断言能验证规则已经加载，生成内容是否遵守规则还要另行评估。

## 注册与发现

- 隔离工作区｜docs/learning/labs/lesson11.py:13-20:18｜nanobot/agent/skills.py:47-52:49｜将模板复制到临时目录的 skills/daily/SKILL.md。构造加载器时传入工作区根目录，它会自己拼接 skills。内置目录指向空位置，实验退出时临时目录会被清理。
- 识别目录名｜nanobot/agent/skills.py:84-94:90｜docs/learning/labs/lesson11.py:20-23:22｜发现过程枚举技能子目录并检查 SKILL.md。注册名取自目录名 daily。实验还核对来源是 workspace，避免把同名内置技能误认作自己的版本。
- 对照摘要｜docs/learning/labs/lesson11.py:23-26:25｜nanobot/agent/skills.py:307-315:313｜加载器把名称、描述和相对路径写进技能目录。示例检查摘要里有描述、没有正文标题。要找到完整日报规则，需要继续追踪本轮引用。

## 调用与验证

- 解析引用｜docs/learning/labs/lesson11.py:26-30:28｜nanobot/agent/skills.py:216-227:225｜故意再写一次 $daily。加载器先查可用技能，再按引用顺序去重。断言要求只返回一个 daily，避免相同指令反复占用上下文。
- 装入正文｜nanobot/agent/skills.py:185-191:189｜docs/learning/labs/lesson11.py:28-34:31｜为模型准备正文时，加载器剥离文件头。实验核对指令块来源为 explicit_skills，里面有日报规则，同时去掉了 description 字段。
- 移除引用｜docs/learning/labs/lesson11.py:34-38:37｜nanobot/agent/skills.py:242-250:244｜保持日报材料不变，只移除 $daily。找不到显式引用时返回 None。技能仍可出现在目录里，本轮没有额外插入这份显式指令。

## 动手验证

在已启用开发环境的仓库根目录执行。

```bash
python docs/learning/run.py 11
```

预期结果是先看到 daily 的目录说明，再看到示例请求和包含「已提交」「未提交」「待确认」的指令块，最后显示重复引用和移除引用的验证通过。实验不会调用模型或查询真实 Git 仓库。

变式练习：把技能正文第 4 条补充为「未提供测试时，列出待运行的命令」，再运行一次。比较摘要与指令块，只有正文应随之变化。若想验证日报质量，可根据示例请求手写一份三段式报告，逐项核对证据。

<details>
<summary>为何把文件头的 name 改成 report 后，$report 仍可能找不到技能？</summary>

第 5 步使用目录名注册。若要重命名，必须同步修改目录、复制路径、请求中的引用和按名称查找的断言，再核对实际返回的条目。

</details>

<details>
<summary>成功加载日报技能能保证拿到今天的提交记录吗？</summary>

技能提供整理规则。这次实验只有固定输入，提交事实由示例提供。后续需要通过只读查询工具取得实际仓库记录。

</details>
