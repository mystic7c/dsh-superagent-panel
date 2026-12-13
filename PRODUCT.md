# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- 面板的操作者是本人与少数同事，各自通过 DeepSeek Harness Web UI 左侧栏的「超级智能体」进入。
- 使用场景：目标与工单在后台持续推进，人不在现场；回到面板时需要快速判断「现在推进到哪、要不要我做什么」，而不是从头读过程。
- 多人共用，意味着状态、证据、阻塞原因必须对没有上下文的同事可读，不能依赖操作者的记忆或群聊上下文。

## Product Purpose

把「群消息接单 → 开 worktree 执行 → 闸门 → MR → 人工验收 → 交付」这一循环从 CLI、聊天记录和台账文件收进一个页面。产品以**目标**为中心：一个目标一轮轮把工单推进到声明的终点，工单只是它的工作单元。成功意味着：人能在一次查看里拿到结论、判断下一步动作，并就地完成干预或验收。

## Positioning

宿主里唯一的「目标—工单—证据」权威视图：面板不自己计算进度、`nextAction` 或「是否需要你」，一律读 Host 投影；群消息判定可回放、可人工标注正确/误报/漏报。这是同类看板无法照抄的部分——状态只能有一个有效来源。

## Operating Context

- 入口：DeepSeek Harness Web UI 左侧栏；目标也可以由群里发送「目标：…」发起，面板不替人往群里发这一步。
- 中心对象：目标（G-xxxx）、工单（`tkt_…` / 群内短码 `T-XXXXX`）、用例规格（AC 表）、运行记录、MR/CI、worktree、Bot 成员。
- 人的动作：确认/否决议题、写补充意见或否定、人工 AC 确认、验收（accept / reject / 打回）、放行闸门、停止或继续运行、回答 worker 提问、修改配置。
- 环境：本地仓库 clone + GitLab / Octo；引擎随插件内嵌运行（过渡形态），面板与会话可跨机；状态目录可隔离。

## Capabilities and Constraints

- 当前页面包含驾驶舱、流水、成员、设置。新版设计在驾驶舱内提供“需要你 / 全部目标”，目标工作区呈现协作链与泳道，候选与 AC 审阅使用宽内容区，工单快速交接使用抽屉。详细页面与交互要求见 `docs/ui-redesign.md`。
- 客户端是宿主内嵌的 ES 模块 + JSX，esbuild 打成单文件 `client/index.js`（宿主只认 `window.__ModuleLoader__.load(...)`）；样式是一段 CSS 模板字符串 `client/src/style.js`。
- 配色必须接宿主 `--dsw-alias-*` 变量；面板自建的 `--sa-*` 层在此之上。宿主提供 light / dark 两套主题，浅色已按 AA 抬升，深色对比度尚未实测。
- 中英双语（`locale/zh.json`、`en.json`），中文为主。
- 状态与进度全部来自 Host 投影，面板不得自行推断。
- 2026-12-11 用户确认：本轮 UI 重设计允许重排页签与页面结构，不局限于换肤；优先解决「找不到下一步」「状态与证据看不懂」「视觉气质不专业」。

## Brand Commitments

- 名称「超级智能体」/ SuperAgent Panel；它是宿主左侧栏的固定入口，关闭界面不等于停止目标。
- 语气：结论与下一步优先，执行过程逐层展开；状态靠语义色与文字表达，不用 emoji 或彩色图标做状态指示。
- 新版 UI 的开发依据为 `docs/ui-redesign.md` 及 `docs/prototypes/c1-review/`。视觉与交互以 `docs/prototypes/goal-cockpit.html` 为参考，重视协作、交接和推进的动态表现。
- `DESIGN.md` 记录既有实现，后续 UI 落地时按实际组件与 token 更新设计系统及生成 sidecar。

## Evidence on Hand

- `docs/ui-redesign.md`：2026-12-13 固化的新版 UI/UX 设计规格、动效、数据衔接与验收路径。
- `docs/prototypes/c1-review/`：真实 C1 素材的独立交互原型，包含演示交接、卡片流转、阻塞、AC 审阅和模拟回执。
- `docs/pages.md`：当前逐页信息架构与必须表达的状态。
- `docs/reference/goal-contract.md`：现有目标兼容语义、动作、状态和投影。
- `docs/prototypes/`：既有状态截图与可交互 `goal-cockpit.html`（内置 fixture，不连 Host）。
- `docs/images/`：真实运行截图；`docs/ui-workflow.md`：UI 改动流程（impeccable 编辑 + web-design-guidelines 审查）。
- `.impeccable/critique/2026-11-23T10-23-15Z__client-src.md`：上一轮诊断。
- 无真实多租户、定价或客户证据；后续工作不得编造。

## Product Principles

1. 结论与下一步优先，执行过程按需展开。
2. 面板是投影，不是第二本账。
3. 每次人工干预与自动化判定都留下可回放的证据。
4. 人的决定权高于自动化：权限、预算、范围与人工 AC 始终由有权人决定。
5. 密度是功能：这是小团队的高频操作界面，不为留白牺牲信息。
6. 协作可见，交接方向、任务责任者、工单位置、证据和阻塞原因在同一上下文内可读。
7. 动态解释实际变化，卡片移动、节点接手和结果反馈由有效状态触发，演示和历史回放标明其上下文。

## Accessibility & Inclusion

- 键盘可达；焦点环不得用 `outline: none` 删除。
- 11–12px 文本按 AA 校验，宿主 light / dark 各算一次。
- 状态不能只靠颜色传达，须有文字或图形辅助。
