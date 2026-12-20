# 跨入口统一决定请求身份与幂等守卫

目标决定（AC 确认、补证、契约确认、候选绑定、例外、签收、发现处理、节点动作、程序/运行槽位核对、验证导入、计划采纳/修订/拒绝等）从面板、API 或群回复提交时共用 `lib/live/decision-request.js` 与 `lib/live/decision-lock.js`。入口只负责把可信上下文（目标、操作者、来源、消息标识）和动作载荷交给守卫，不再各自实现一套幂等或版本校验。

## 请求身份

`buildDecisionIdentity` 生成版本 1 的统一身份：

- `goalId`：目标作用域，必须与路由/台账目标一致；跨目标的重放返回 409 `decision.cross-goal`，目标声明冲突返回 `decision.goal-mismatch`。
- `action`：规范动作名（如 `contract.confirm`、`plan.adopt`、`program.reconcile`），别名在 `normalizeDecisionAction` 归一。
- `snapshot`：按动作取目标快照（契约修订、被测 target、计划 ID/修订、候选、回复码、发现/失败/验收摘要、节点/槽位、AC 等）。新请求缺少必需快照字段一律 409 `decision.snapshot-missing`，不按当前状态补齐。
- `contentDigest`：对排序后的决定语义字段做规范化 SHA-256；排除时间、随机数、传输元数据和 `actor`/`source`/`channel*` 等可信身份字段。
- `requestKey`：调用方为一次用户意图生成的稳定键（API 支持 `Idempotency-Key`/`requestId`；群回复无显式键时由服务端消息标识确定性派生）。同键同目标同摘要幂等，异摘要 409 `decision.request-conflict`。

操作者和来源只取服务端可信上下文；请求体夹带或与可信上下文冲突的 `actor`/`source`/`channel` 字段返回 409 `decision.forged-identity` 并留痕。

## 串行边界与持久回执

`withDecisionLock(stateDir, fn)` 用进程内队列加 `decision-requests.lock` 文件锁（原子创建、PID/时间过期回收、可配置超时与陈旧阈值）串行化每个状态目录的决定。陈旧锁回收使用 `.reclaim` 保险目录与 token 条件删除：回收前重读锁文件并核对 token 和存活状态，只删除仍属于被观察持有者的锁，不会误删新持有者的锁；卡死的保险目录超过陈旧阈值后可被回收。

守卫在锁内：

1. 校验身份与伪造字段；
2. 读取 `decision-requests.json`，按 `requestKey` 检查跨目标、摘要与状态；已提交条目直接返回首次结果并标记 `replayed: true`（不会因当前快照前进而失效）；
3. 先落 `pending` 登记，再执行领域写入；成功后将决定、回执与领域状态标记为 `committed`。只有明确在写入前被拒绝（`decisionNotApplied`）的请求才移除 pending；领域写入后出错或登记提交失败时保留 pending 与已生效的领域记录，不清除首次生效证据；
4. 崩溃或长请求遗留的 `pending` 在同键重试或锁内对账时，按权威领域台账确认真实结果：台账已写则补记 `committed` 并返回首次回执；台账未写则移除 pending 后仅执行一次；无法确认返回 409 `decision.pending`，不重复执行副作用。

拒绝、冲突、过期快照/旧码、跨目标、伪造身份与待对账失败统一追加写入 `stale-decisions.json`（`StaleDecisionArchive`），包含统一请求键、目标、动作、期望/当前版本、原因码与摘要；不覆盖首次生效记录。同键同内容归档幂等。

## 入口与副作用

- Host 路由 `index.js` 从认证上下文注入操作者与来源；`engine.js` 的 `ac.confirm`、`workflow.confirm`/`workflow.decide`/`workflow.accept`/`workflow.retry`/`workflow.resolve-finding`、发现处理、节点动作及群回复命令统一进入守卫。
- `goals.js` 的 AC/契约/补证/候选/例外/签收/槽位核对/验证导入等台账写入口在决定锁内校验修订、target、候选/槽位快照与旧回复码；旧码或过期快照 409 并归档。
- `coordination.js` 的 `plan.adopt`/`plan.revise`/`plan.reject` 在共享决定锁内完成校验、决定与副作用；自动采纳与恢复路径复用同一守卫。计划采纳的副作用以决定/回执 ID 为幂等键，重放不重复创建任务或实例。
- `goals.js` 的 `validation.import` 已提交请求重放只校验并返回首次落盘记录（仍检查原记录签名与元数据），不因契约修订/候选前进改判过期；历史崩溃孤儿的记录原件存在但索引缺失时，重放会补回索引。
- `workflow.node` 节点状态改动与不可变决定记录经 `WorkflowStore.commitRecord` 同一次串行写落盘；对账要求记录已在索引中才算 `committed`，旧版本“领域已写、决定记录缺失”的 pending 凭节点更新时间与改派/重试结果补写决定记录后返回首次回执，不永久 409。
- 直接调用 `coordination.adoptPlan`/`rejectPlan` 的旧兼容回退路径同样进入统一守卫：无显式 `requestId` 时派生稳定的 `legacy-adopt:<collabId>:<planId>` / `legacy-reject:<collabId>:<planId>` 键，同键同内容重放不重复写计划决定与回执；同键异内容、跨目标与目标声明冲突 409 并写入协同范围的拒绝归档；pending 对账以 `planDecisions` 与 `planReceipts` 为准，已写回放、未写才执行一次。
- 客户端面板为同一意图保留稳定 `requestId`/`requestKey`，内容或快照变化才换新键；提交中禁用按钮，409 保留输入并提示刷新/核对，重放回执以 `role=status` 标明「已处理（非新生效）」。

## 限制与边界

- 锁与登记都在插件状态目录；多状态目录或多实例共享同一份领域台账不在支持范围。
- 僵尸/超时锁回收依赖 PID 存活与时间阈值；进程被强杀后未提交的 `pending` 需由同键重试或下次锁内对账收敛，不自动猜测结果。
- 拒绝归档不保存敏感凭据或伪造字段原值，仅保留原因码与快照版本。
