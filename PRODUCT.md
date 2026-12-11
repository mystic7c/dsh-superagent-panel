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

- 四个页签：驾驶舱（目标与队列）/ 流水（来源 / 触发 / 评估）/ 成员（Bot / 会话）/ 设置；工单详情与执行队列走抽屉。
- 客户端是宿主内嵌的 ES 模块 + JSX，esbuild 打成单文件 `client/index.js`（宿主只认 `window.__ModuleLoader__.load(...)`）；样式是一段 CSS 模板字符串 `client/src/style.js`。
- 配色必须接宿主 `--dsw-alias-*` 变量；面板自建的 `--sa-*` 层在此之上。宿主提供 light / dark 两套主题，浅色已按 AA 抬升，深色对比度尚未实测。
- 中英双语（`locale/zh.json`、`en.json`），中文为主。
- 状态与进度全部来自 Host 投影，面板不得自行推断。
- 2026-12-11 用户确认：本轮 UI 重设计允许重排页签与页面结构，不局限于换肤；优先解决「找不到下一步」「状态与证据看不懂」「视觉气质不专业」。

## Brand Commitments

- 名称「超级智能体」/ SuperAgent Panel；它是宿主左侧栏的固定入口，关闭界面不等于停止目标。
- 语气：结论与下一步优先，执行过程逐层展开；状态靠语义色与文字表达，不用 emoji 或彩色图标做状态指示。
- 当前视觉契约在 `DESIGN.md`，本轮重设计会替换它（用户已知晓并确认）。

## Evidence on Hand

- `docs/pages.md`：逐页信息架构与必须表达的状态。
- `docs/goals-direction.md` §13：目标契约与投影数据。
- `docs/prototypes/`：18 张 1440 宽原型截图 + 可交互 `goal-cockpit.html`（内置 fixture，不连 Host）。
- `docs/images/`：真实运行截图；`docs/ui-workflow.md`：UI 改动流程（impeccable 编辑 + web-design-guidelines 审查）。
- `.impeccable/critique/2026-11-23T10-23-15Z__client-src.md`：上一轮诊断。
- 无真实多租户、定价或客户证据；后续工作不得编造。

## Product Principles

1. 结论与下一步优先，执行过程按需展开。
2. 面板是投影，不是第二本账。
3. 每次人工干预与自动化判定都留下可回放的证据。
4. 人的决定权高于自动化：权限、预算、范围与人工 AC 始终由有权人决定。
5. 密度是功能：这是小团队的高频操作界面，不为留白牺牲信息。

## Accessibility & Inclusion

- 键盘可达；焦点环不得用 `outline: none` 删除。
- 11–12px 文本按 AA 校验，宿主 light / dark 各算一次。
- 状态不能只靠颜色传达，须有文字或图形辅助。
