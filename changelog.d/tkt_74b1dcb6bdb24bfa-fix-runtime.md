---
type: fix
title: 修复运行时健壮性：宽松 JSON 围栏提取、退出核对放行与工作流可恢复等待
---
背景：design/investigate/review 的结构化 JSON 围栏提取各写一套且过严（缩进、附加标签、前置坏示例都会失败）；`/ticket/:id/run` 在未核对中断退出时先回 202 再异步失败，且没有核对放行入口；工作流节点在 `dispatching` + 工单 `ready` + run `interrupted/stopped` 时无限停在等待核对。

修改点：`lib/util.js` 新增共享 `parseLastJsonFenceObject`（缩进围栏、`json` 附加标签/大小写、忽略前置坏块、取最后一个可解析对象，缺块/全坏区分报错），`lib/live/workflow-run.js` 的 legacy/method@1 design、investigate 与 review verdict 统一改用并放宽冲突提示；`lib/live/engine.js` 新增 `acknowledgeInterruptedRun` 审计（不改写旧 run），`index.js` 新增 `POST /engine/ticket/:id/acknowledge-run` 并在 `/run` 启动前同步预检返回 409 `run_exit_unverified`；`lib/live/workflow-run.js` 将可恢复等待建模为 `waiting-external`（`workflow.ticket-run-interrupted-waiting`），由现有 `workflow.retry` 重开新尝试；面板工单详情增加「核对并放行」内联表单与审计展示，核对后主操作变为「重新运行」，补齐中英文文案并重建 `client/index.js`。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过；`node scripts/check-keys.mjs` 通过；`npm run check:js` 通过；`node --test lib/live/*.test.js` 2125/2125 通过；`node scripts/render-check.mjs` 通过；`node scripts/check-method.mjs` spec/trace/architecture/docs 全部 ok；`node --test scripts/release.test.mjs` 12/12 通过。
