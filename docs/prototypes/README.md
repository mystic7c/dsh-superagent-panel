# 目标面板原型（goal-cockpit）

`docs/goals-direction.md` 的可交互落地稿。单文件、无依赖，直接双击 `goal-cockpit.html` 打开；
数据是内置 fixture，交互全部在本地完成，不连 Host。行为与契约以 `docs/goals-direction.md` §13 为准，
本文件只管布局、状态与文案。

| 画面 | 截图 | 打开方式 |
| --- | --- | --- |
| 驾驶舱 · 按阶段 | `goal-cockpit-1440.png` | 默认 |
| 驾驶舱 · 按成员 | `goal-cockpit-bot-1440.png` | `?view=bot` |
| 驾驶舱 · 待确认（群内确认卡） | `goal-cockpit-queued-1440.png` | `?goal=G-000122` |
| 驾驶舱 · 已叫停（叫停清单） | `goal-cockpit-stopped-1440.png` | `?goal=G-000121` |
| 驾驶舱 · 只看需要你 | `goal-cockpit-rail-filter-1440.png` | `?filter=need` |
| 驾驶舱 · 规格自举（缺用例规格） | `goal-cockpit-bootstrap-1440.png` | `?state=bootstrap` |
| 群内确认卡 · 缺规格自举 | `goal-cockpit-confirm-bootstrap-1440.png` | `?modal=confirm:invoice` |
| 用例规格抽屉（来源 / 版本 / 解析告警） | `goal-cockpit-specs-1440.png` | `?drawer=specs:G-000123` |
| 候选 AC 抽屉（范围外现象） | `goal-cockpit-candidates-1440.png` | `?drawer=candidates:G-000123` |
| AC 对照表抽屉（本轮验收状态） | `goal-cockpit-ac-1440.png` | `?drawer=ac-table:G-000123` |
| 规格 AC 表（六列原文） | `goal-cockpit-spec-ac-1440.png` | `?drawer=spec-ac:G-000123` |
| 执行队列（原执行页入口） | `goal-cockpit-queue-1440.png` | 顶栏「队列 3」或 `?drawer=queue` |
| 工单详情（分支 / worktree / 闸门） | `goal-cockpit-ticket-1440.png` | `?drawer=ticket:T-8F2E` |
| 确认卡 · 收款（AC 摘要） | `goal-cockpit-confirm-receipt-1440.png` | `?modal=confirm:receipt` |
| 流水（来源 / 触发 / 评估） | `goal-cockpit-flow-1440.png` | `?screen=flow` |
| 成员 | `goal-cockpit-members-1440.png` | `?screen=members` |
| 设置（来源 / 运行 / Worker / 派单 / 仓库 / 写权限 / 变更历史） | `goal-cockpit-settings-1440.png` | `?screen=settings` |
| 设置 · 仓库（规格路径与探测结果） | `goal-cockpit-settings-repos-1440.png` | `?screen=settings&pane=repos` |
| 设置 · 运行（目标模式 / 执行器 / 收敛） | `goal-cockpit-settings-runtime-1440.png` | `?screen=settings&pane=runtime` |
| 成员 · 编辑工作记忆 | `goal-cockpit-notes-1440.png` | `?screen=members&member=claude`（点「编辑」） |
| 空态（还没有目标） | `goal-cockpit-empty-1440.png` | `?state=empty` |
| 流水空态 | `goal-cockpit-flow-empty-1440.png` | `?state=empty&screen=flow` |
| 新建目标确认卡 | `goal-cockpit-newgoal-1440.png` | `?modal=new` |
| 宿主断线 | `goal-cockpit-offline-1440.png` | `?state=offline` |

URL 参数：`screen=flow|members|settings`、`flow=source|trigger|evaluation`、`member=<botId>`、
`pane=<settingsPane>`、`goal=<goalId>`、`filter=need|queued|stopped`、`view=bot`、`state=empty|offline|loading|bootstrap`、
`drawer=<kind>:<payload>`（`issue`、`specs`、`candidates`、`ac-table`、`spec-ac`、`queue`、`ticket`、`member`、`evidence`、`report`）、
`modal=new|confirm:<optionKey>`。
页面上的跳转会把当前状态写回 URL，刷新可复现。

驾驶舱里有两处规格入口，都在证据条下方：**规格**（来源 / 版本 / digest / 解析告警 / 台账只存引用）与
**候选 AC**（范围外现象登记为候选，由后续目标承接，不塞进本目标验收）。缺用例规格的目标（见 `?state=bootstrap`）
不在主流程里硬等：先跑交付型「起草用例规格」、群里确认 AC 内容、规格 MR 按仓库规则合入，再进入收敛第 1 轮。
设置 → 仓库里能看每个仓库的探测结论（层级 / 缺口 / 下一步），行尾「重新探测」只弹示例结果。
执行页删除后：队列在顶栏「队列 N」，工单详情从队列行、现象抽屉或成果包进入；队列抽屉里保留手工建单与暂停执行器。
规格 AC 表（六列）与 AC 对照表（本轮验收状态）是两张表，入口都在规格 / 条件抽屉里。

原型内的「演示一轮 / 重置」只是把 fixture 跑一遍，用来核对状态流转（失败 → 返工 → 复验 → 终点），
不是产品功能。主题只做了浅色；落地时颜色换成 `--dsw-alias-*` token。


## 原型对齐的检查

`client/src/prototype-css.js` 是从 `goal-cockpit.html` 复制出来的原型 CSS（`node scripts/sync-prototype-css.mjs` 重新生成，
不要手改）。规则只有类名真被渲染时才生效，所以另有一个清单式检查：

```
node scripts/proto-parity.mjs
```

它固定 106 个块（驾驶舱 43、流水 16、成员 16、设置 31），逐块确认「面板源码里发出了该原型类名或它的别名」且
「原型 CSS 里确有该规则」。要新增一个照原型做的块，把它加进清单；要故意不做，就在脚本的注释里写清原因，而不是让它悄悄缺着。
它也已经接进 `scripts/render-check.mjs`（CI 跑的那个闸门），所以清单缺块会让闸门红灯。

## 原型 CSS 的覆盖率

`node scripts/proto:coverage`（静态分析，不需要浏览器）回答一个比例问题：从原型复制进来的 669 条规则里，有多少条的类名
在面板里真的有渲染点。当前 **341 / 669 条规则在命中**，其余按来源分成三类：

- **面板用自己的组件渲染同一块**：`modal` / `modal-backdrop` / `toast` / `popover` / `drawer` / `switch` / `dot` / `banner` /
  `kv-row` / `timeline-item` / `screen-row` / `stop-row` / `confirm-grid` / `mn-group` / `member-nav` / `member-head` /
  `node-state` / `lane-live` / `lane-output` —— 这些是还没把面板组件换成原型节点的部分，也是「100% 视觉一致」剩下的那截。
- **外壳**：`app` / `rail-note` / `top-right` / `proto-form`，原型的整页外壳，面板嵌在 DSH 里没有对应节点。
- **别名已覆盖但原型仍按自己的类名写了一遍**：生成器会同时产出别名选择器，这部分不影响命中。

这个数字是「值」层面的进度尺；像素级还需要在 1440 宽下用 `getComputedStyle` 逐块比对（`docs/goals-direction.md` §13.9
的双基线：类名/结构靠清单，具体数值靠量）。
