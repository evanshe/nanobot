# 第二十八课 · 用可复现实验记录架构决策

为单用户、离线、只读 Git 查询选定交付方案。先验证功能和依赖边界，再改变一项业务条件，观察什么情况下需要重新评估。

## 约定决策范围

- 明确问题｜docs/learning/labs/lesson28.py:30-38:31｜docs/learning/labs/lesson26.py:15-23:15｜本次只决定本地 Git 查询如何交付。用户要得到可核对的分支、提交和文件状态。若需求包含共享网关，本次测试缺少鉴权、并发和恢复证据，先进入复评。
- 复核结果｜docs/learning/labs/lesson28.py:41-47:43｜docs/learning/labs/lesson26.py:100-106:101｜先在临时仓库重跑第 26 课，比较答案、调用次数和工作区状态。任何一项断言失败都会中断验收。原框架缺席时明确记录，不能写成两者已通过对照。
- 分离约束｜docs/learning/labs/lesson28.py:33-38:36｜docs/learning/labs/lesson26.py:18-23:23｜当前用户需要能用标准库和 Git 独立运行，还要求一次工具调用完成查询。记录一次耗时供排查异常，但没有设定延迟目标，因此计时不参与选择。

## 验证依赖

- 新开解释器｜docs/learning/labs/lesson28.py:24-27:26｜docs/learning/labs/lesson28.py:13-18:16｜同一个 Python 解释器用 -I 和 -S 启动子进程，忽略环境注入并跳过 site 初始化。显式加入课程目录，让它能找到 labs。这里只隔离 Python 导入环境，仍须能在系统上找到 Git。
- 复跑同一任务｜docs/learning/labs/lesson28.py:17-23:20｜docs/learning/labs/lesson26.py:39-45:42｜把临时目录作为独立参数传入子进程。先拍基准快照，再执行自研查询，最后检查返回值和仓库状态。复用相同样本可以把差异集中在导入环境上。
- 区分验证边界｜docs/learning/labs/lesson28.py:19-24:23｜docs/learning/labs/lesson26.py:48-55:50｜子进程断言没有加载 nanobot。原框架的导入只发生在可选的 native 路径中。这个实验支持当前离线命令的独立性，未覆盖所有未来插件或操作系统。

## 写下决定

- 选择本地方案｜docs/learning/labs/lesson28.py:44-50:48｜docs/learning/labs/lesson28.py:30-38:38｜独立验证成功后，决定采用 mybot 提供本地只读查询。保留 nanobot 作为对照实现。交付收益是安装条件简单，代价是自研团队需自行维护协议和回归用例。
- 改变需求｜docs/learning/labs/lesson28.py:48-54:51｜docs/learning/labs/lesson28.py:30-34:32｜保持已有测量不变，仅将 need_gateway 设为 True。决策变为重新评估。下一次比较应使用两套候选方案各自的鉴权、并发和恢复测试结果。
- 设置退出条件｜docs/learning/labs/lesson28.py:51-54:54｜docs/learning/labs/lesson28.py:33-38:34｜最后一条断言模拟缺失独立运行证据的情况，结果应为暂缓。真实的隔离子进程失败时，check=True 会直接中止程序。修复依赖后需要从头运行验收。

## 动手验证

在仓库或实验包根目录执行，使用 Python 3.11 以上版本并确保本机 Git 可用。

```bash
python docs/learning/run.py 28
```

预期依次出现 Git 对照记录、独立验证通过、本地采用 mybot、共享网关需求触发复评。若跳过原框架，结论只能说明 mybot 满足本地条件。

变式练习：在实验副本最后追加以下断言，保持与 main 内末条断言相同的缩进。它模拟工具被重复执行，验证即使文本未变也会暂缓交付。

```python
from dataclasses import replace
changed = {"mybot": replace(results["mybot"], executions=2)}
assert decide(changed, isolated=True, need_gateway=False).startswith("暂缓")
```

写一份简短决策记录，依次说明交付对象、硬性条件、实际验证结果、未验证能力、维护代价和触发复评的条件。将「已验证」和「仍待验证」分别填写。

<details>
<summary>为何没有把缺少 nanobot 写成自研方案获胜？</summary>

缺少原框架意味着没有直接对照结果。我们只知道自研实现能满足当前受限任务，仍然可以独立决定是否交付。

</details>

<details>
<summary>如果未来要提供多人共享网关，应先补什么？</summary>

先为两种实现准备同样的用户隔离、并发请求、断线恢复和重启场景。确认访问边界与消息归属之后，再比较安装和维护成本。

</details>
