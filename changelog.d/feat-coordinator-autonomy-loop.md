---
type: feat
title: 协同全自动推进闭环（自动启动、自动派单、实例执行与预算结算）
---
背景：目标要求这版安装后能对真实项目目标自动推进，而不是每步人工点击。上一版只在面板/API 手动触发协调者模型、计划采纳转工单和结论验收；成员工单执行仍走普通 Bot 路由，未强制采用实例岗位/后端/模型，协同 token 预算也未约束执行器。

修改点：`lib/live/coordination.js` 策略新增 `autoStart`、`autoRun`、`autoDispatch`、`autoAcceptConclusion`，并允许显式 `autoAdopt` 含 `initial`（由可信创建策略整体授权初始计划，默认仍关闭）；`lib/live/engine.js` 在 `createCollaboration` 支持自动启动（创建即入队、唤醒并运行协调者模型），计划提出/修订命中策略时自动采用初始计划/普通只读调整，采纳后自动把就绪任务转为真实 Ticket 并按执行器配置派发，任务事件自动唤醒并自动运行协调者模型，工单状态回写计划/成员任务并自动就绪后继、派发后继，结论包自动验收关闭，`goalTick` 与派发完成回调执行 `collaborationTick`（工单状态同步、自动派发、自动唤醒、自动验收）；`dispatchCollaborationTask` 把成员实例信息写入 Ticket `collaboration` 元数据与路由交付类型；`lib/live/executor.js` 对协同 Ticket 使用成员实例冻结的有效执行说明构造虚拟 Bot（岗位 prompt、后端、模型、职责/规范/交付/数据范围进入 worker brief），不再依赖普通 Bot 选择，并在执行前检查协同 token 预算、执行后把 worker usage 记入协同台账；`client/src/coordination.js` 增加自动启动/初始自动采用/自动运行模型/自动派单/自动收口验收策略开关并重建客户端产物；补单测、渲染断言与文档。

验证：`node --test lib/live/*.test.js` 2004/2004（新增全自动策略 3 项与执行器虚拟 Bot/预算 2 项测试，含全自动闭环测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 691 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs`（1863 literal / 1239 shared / 2637 page-local / 677 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、proto parity/coverage/values、check:states、check:routes、check:docs 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（251.3 秒）。
