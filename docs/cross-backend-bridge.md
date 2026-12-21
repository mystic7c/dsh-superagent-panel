# 跨后端受控执行桥（UC-CROSS-BACKEND-BRIDGE）

DSH 与 CLI 后端（Codex/Claude 等）共享同一套任务包、证据交换、取消/未知退出与换后端接手边界。

## 组成

- `lib/live/cross-backend-bridge.js`：纯校验与 durable 台账 `cross-backend-bridge.json`（schemaVersion=1，
  tmp+rename 原子写，锁内检查+预留守恒）。
  - `buildTaskPackage` / `validateTaskPackage`：schemaVersion=1 必填字段（packageId、goalId、planId、
    planRevision、taskId、taskVersion、instructionsEffective、permissions、toolConstraints、budget、
    evidenceRefs、sender、target、digest）与 canonical SHA-256 摘要；缺字段（含缺少 digest）/未知权限键/
    摘要不符默认拒绝。
  - `exchangeEvidence`：来源绑定服务端权威 `{instanceId, backend, runId, roleId, roleVersion}`，写入协同消息
    `origin`、版本与幂等键；伪造来源 403，跨目标/过期修订 403/409；同键同载荷复用、异载荷 409。
  - `checkToolPolicy`：只返回 allow / tool_missing / constraint_unenforced / downgrade_required；不静默扩大权限。
  - `recordAttempt` / `markUnknownExit` / `reconcile`：未知退出保留 unknown 占位，阻止同 requestKey/attempt 重放；
    仅显式核对（released|consumed + reason + requestId）可结清，核对幂等、异载荷 409。
  - 新任务包的 `budget.reservationId` 标识运行预留。旧包以原摘要验证，重放只忽略已退役的 Token 预算字段，仍拒绝改绑。交接面板按记录条数区分预留、待核对和已结算，已释放的预留不计入已结算。
  - `acceptHandoff`：复用 `HandoffPackageStore` 的交接包，核对目标、权限子集（allowTools⊆、denyTools⊇、
    writeRoots⊆、network≤）、原运行预留与归属；登记键 `reservationId|runId` 幂等，
    同一接手返回原回执，异摘要或改绑冲突返回 409。Token 仅统计，缺失用量、迟到上报和历史上限不影响接手。
- 生产接线：
  - `executor.js`：派单前构造并校验任务包、校验工具策略（缺工具/无法强制则前置拒单且不写预留），run 记录
    `worker.origin`，退出未确认（exitConfirmed=false 或 worker 异常）将桥尝试标记 unknown。
  - `engine.js`：`bridge.exchange-evidence`、`bridge.tool-downgrade`（需显式 confirmed，走 propose/adopt 生成
    新计划修订并记录 grant，旧修订包不得再派）、`bridge.reconcile`、`bridgeView`；普通 `message.add` 同样绑定
    服务端权威来源，payload 自报身份/后端不一致返回 403，跨目标返回 403；`loadHandoffPackage` 在校验交接包时
    必须走 `acceptHandoff` 并核对权限与原运行预留，失败不落回执；默认生成的交接包（无 `payload.bridge`）
    同样完整校验，重复加载按原预留/runId 幂等，异 runId 冲突 409。
  - 协调者替换（`replaceCollaborationCoordinator`）在切换协调者之前同样走 `loadHandoffPackage` →
    `acceptHandoff`，透传 `payload.bridge` 接受权限、运行预留与幂等校验，越权/篡改预留/重复登记在切换前
    拒绝且不留交接包；`coordination.replaceCoordinator` 失败时回滚交接加载回执、bridge 接手回执/登记以及
    角色与交接包（含新增继任/旧实例快照恢复），同 `requestId` 重试收敛为一次接手与一次登记。
  - 普通协同消息、`bridge.exchange-evidence`、`bridge.tool-downgrade` 除服务端权威 run/instance 外，还校验
    实例 `createdBy` 与当前认证 actor 的绑定（缺省为 `local-operator`）；认证 peer 不能仅凭已有实例 id 冒用
    发送，跨 peer 或未认证冒用返回 403 `bridge.refused.forged-origin`。`index.js` 的目标、实例、协同与协同
    动作路由把认证 `peer` 透传给引擎，保证生产路径完成绑定。
  - `index.js`：`GET engine/bridge`（只读视图）、`POST engine/bridge/reconcile`；目标/实例/协同写路由透传
    认证 `peer`。
  - `coordination.js`：消息 `origin`、`senderVersion`、`packageRef`、`bridgePlanRevision` 随消息落入指纹与台账。
- 客户端：`client/src/bridge.js` 的 `BridgeView` 挂载在工单详情与协同详情，展示任务包摘要、工具约束降级
  确认、unknown 占位与显式核对表单、接手回执；zh/en 文案覆盖 `bridge.*`，状态/拒绝使用 `role=status|alert`，
  动作为原生 button；降级确认与显式核对均为独立 `role=dialog`（aria-modal），支持 Tab/Shift+Tab 焦点陷阱、
  Escape 关闭并还原焦点，打开后焦点落到首个控件，错误出现后焦点落到首个可操作控件（加载失败为重试按钮）；
  `scripts/render-check.mjs` 覆盖这些可访问性断言与降级未确认前不提交的反例。

## 边界

- 桥只输出声明、校验与台账记录；工具执行仍由 worker/worker-cli 完成，git/闸门仍归 executor。
- 证据与消息复用协同台账，交接复用交接包存储，并发布局复用 concurrency 的进程内锁与 poolStatus。
- 既有后端、执行器、协同与共享约束语义不变；旧任务包不携带显式 `bridge.toolConstraints` 时按
  `unconstrained` 明确记录，不冒充强制隔离。
