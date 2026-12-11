---
version: 1
slug: "client-src-cockpit-js"
primary_target: "client/src/cockpit.js"
related_targets: ["client/src/live-ui.js"]
---

# 驾驶舱（面板整体）

## Scope
- Visitor mode: Operate
- Primary target: client/src/cockpit.js（四页共享外壳）
- Related: client/src/live-ui.js、client/src/style.js

## Direction contract

THESIS: 面板是一张目标账——状态、下一步与证据在一张可排序的目标表里读，右侧抽屉给处理；拒绝 KPI 卡拼贴、卡片流与装饰性仪表盘。

OWN-WORLD: 白底、面 #FAFAF9、线 #E6E6E3、墨 #17181A、次 #6E7074、强调 #3B6FE0（只给激活与链路）、绿 #2C7A4B / 琥珀 #A16207 / 红 #B42318 只表状态；PingFang SC 13px、数字与元信息等宽；平面、1px 细线、4/8 栅格、表头可排序、行 hover、选中行 2px 蓝线；无渐变、玻璃、阴影光效或圆角装饰。

STORY: 一眼看到每个目标进行到哪、谁在等、卡在哪；点一行在右侧抽屉看到契约、AC 条、下一步与证据，直接处理、补充意见或叫停。

FIRST VIEWPORT: 顶栏 52px（超字标 + 驾驶舱/流水/成员/设置 + 右侧引擎状态与需要你）；筛选条 48px（全部/进行中/等待你/失败 chips + 数据更新于）；全宽目标表 7 列（目标、工单/状态/阶段/负责人、Agent 最近活动、待办、更新时间）7 行真实数据，选中行 2px 蓝线；右侧抽屉 372px（契约版本与 5 条 AC 分段条、终点、协同、下一步指向、证据链接、叫停/补充意见/打开协同）。

FORM: 第 3 项/5，目标表 · Linear issues 式，seed:9b0529254db8e3d6。

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Unresolved
- 流水/成员/设置是否保留独立页（用户授权按任务组织，不强制四页）。
