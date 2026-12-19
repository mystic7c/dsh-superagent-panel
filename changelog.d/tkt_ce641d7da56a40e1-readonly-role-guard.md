---
type: fix
title: 派发前执行只读岗位守卫，拒绝写任务并将临时说明冲突转未决
---
背景：只读岗位/实例收到写任务、写交付或写工作流节点时缺少统一派发前校验；临时提示词或工单说明与只读约束冲突时也会直接进入执行，存在越权改动风险。

修改点：新增 `lib/live/role-guard.js` 共享纯判定与快照/幂等模型（`allowed` / `rejected` / `pending_human` / `needs_review`，结构化错误码与冲突点）；在 `lib/live/executor.js`、`lib/live/engine.js`（协同任务派发与人工确认/改派）、`lib/live/workflow-run.js` 派发前接入守卫，先于 attempt/预算/并发槽/worker，拒绝不改派、不启动、不占名额；只读岗位写任务/写交付/写节点返回 `role_guard_readonly_write`，临时说明冲突转未决（`role_guard_prompt_conflict`），语义不确定转人工审阅（`role_guard_review_required`）；支持绑定输入与岗位快照摘要的人工确认只读继续或改派可写岗位并记录决定/活动，幂等重放与陈旧快照 409；工单详情、协同与工作流节点展示拒绝/未决状态、冲突点与操作入口，中英文案覆盖并重建 `client/index.js`。

验证：`node --test lib/live/role-guard.test.js`（新增 5 项，覆盖只读拒绝写任务/写交付/写节点、正常放行、冲突转未决与需审阅、人工确认幂等与改派、英文与标题指令识别）；全量 `node --test lib/live/*.test.js` 与客户端渲染、键覆盖、类型与 check:js 闸门见工单报告。
