# Changelog

本文件只记录**已发布**版本，最新在上。开发中的改动写在 `changelog.d/`（每个改动一个碎片）；
发布时运行 `node scripts/release.mjs` 聚合碎片、按最高变更类型定版并写入这里。

## [1.8.8] — 2026-12-21

### 跨后端接手仅核对运行预留，移除 Token 限额

背景：旧任务包的 Token 上限可能拒绝已获授权的接手，迟到用量也可能把有效交接误判为过期。

修改点：新任务包保留运行预留号，移除余额计算和请求量比较。历史包继续核验摘要。接手、重放及协调者替换保留身份、权限、原预留和运行归属检查。交接面板按预留状态统计运行记录。按 1.8.7 基线重核 59 条 AC 并更新交接。

验证：执行桥与交接包专项 35/35 通过，覆盖旧上限、缺失及迟到用量、跨重载重放、预留冲突和权限反例。四组本地负载与故障场景通过，真实 DSH 与 CLI 联合验收待执行。

## [1.8.7] — 2026-12-20

### 稳定 i18n-engine-status 测试的异步站点刷新清理竞态

背景：`lib/live/i18n-engine-status.test.js` 的「backend verification and smoke failures keep reason twins」用例在 `engine.refresh()` 两次调用间触发了未等待的 `flushPromotedSites()` 后台任务，`finally` 里的 `rm(stateDir)` 与后台落盘竞争出现 `ENOTEMPTY`，使 CI `test (22)` / `test (24)` 偶发失败（例如 #308/#309 与文档 PR #311 的检查）。

修改点：该用例在 stub `scheduleAutomation/schedule/scheduleVerify/goalTick` 的同一处补上 `engine.flushPromotedSites = async () => {}`，与 `write-serialization.test.js` 的测试桩保持一致；不改变生产代码。

验证：`node --test lib/live/i18n-engine-status.test.js` 连续 30 次全部通过；`node --test lib/live/*.test.js` 通过。

### 报告主张绑定认证身份与计划版本，已验收结论读取时重查验证台账

背景：复核发现节点报告的结构化主张只信任报告自述的提交实例、目标与计划，伪造字段可通过校验；协同视图与已验收结论交接只读取提交时固化的台账快照，台账失效后仍显示可验收并放行父节点；客户端逐行主张输入缺少原件摘要、字节数、记录时间与所属目标，无法提交假设/反证/已证实绑定。

修改点：`lib/live/evidence-claims.js` 的 `normalizeClaims` 支持强制认证提交者并校验计划/修订，`validateReportClaims` 改为要求调用方传入认证 actor、工作流目标、节点计划与修订（比对报告自述的 `goalId`/绑定字段）；`lib/live/workflow-run.js` 从工单/运行/节点认证上下文构造可信绑定并传入节点报告校验；`lib/live/collab-handoff.js` 的 `acceptedConclusionOf` 改为异步，必须用独立台账查询重新求值并拒绝缺少查询或结果未就绪的已验收结论，`collaborationHandoffForNode` 交接前刷新台账；`lib/live/coordination.js` 的 `refreshLedgers` 与 `_visible` 在列表/详情投影时重查台账（同步查询失败或异常按阻断处理），`lib/live/engine.js` 与 `index.js` 的协同视图/详情读取先刷新台账；`client/src/coordination.js` 逐行主张格式补齐 `SHA-256 | 字节数 | 记录时间 | 所属目标` 并默认当前目标，中英文文案与 `scripts/render-check.mjs` 断言同步；更新 `docs/pages.md`。

验证：新增 `lib/live/evidence-claims.test.js` 覆盖伪造报告身份/目标/计划版本拒绝、台账失效后列表投影与已验收结论交接失效；更新 `lib/live/collab-handoff.test.js` 异步交接断言；渲染断言覆盖带摘要/字节数/记录时间/目标的逐行主张提交；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node --test lib/live/*.test.js`、`node scripts/render-check.mjs` 全部通过。

### 约定负载压测与重放/故障/越权/多后端组合验证入口

背景：产品 UC-LOAD-REPLAY 要求按约定负载（100 目标中 10 活动、每协同 ≤4 成员、12 动态任务、40 条主动消息、同时执行 ≤2）
测量状态/详情读取与停止受理 p95（≤1 秒）并单列实际退出耗时，同时把重放、故障注入、越权与多后端差异场景收进同一入口汇总。

修改点：新增 `lib/live/load-replay.js`（夹具、指标汇总与套件编排）、`scripts/load-replay.mjs`（`--load`/`--suite` CLI，
原子落盘、失败非零退出码）、`lib/live/load-replay.test.js`、`docs/load-replay.md`；`lib/live/engine.js` 仅导出既有
`percentileOf` 复用 nearest-rank 口径。停止受理 `stopAccepted` 与夹具退出 `exit` 分开报告，`exitConfirmed=false`
时 `exitMs=null` 标注未确认；组合套件固定顺序 replay→fault→access→backend，失败定位到 scenarioId/场景/步骤。
不改客户端与版本号，不改 `CHANGELOG.md`。

验证：`node --test lib/live/load-replay.test.js` 8/8 通过；`node scripts/load-replay.mjs --load` 与 `--suite`
均退出码 0，负载观测 100/10/≤4/12/40/2-2，p95 均 ≤1000ms（本机 `--load`：stateRead 1.754ms、detailRead 0.162ms、
stopAccepted 9.876ms，夹具 exitMs 91.084ms；套件 4/4 场景通过）。

### 交接后旧身份写隔离统一守卫与所有权代号校验

背景：复核发现实例被撤销写入权（writeRevokedAt）后，activate、scope.bind、rename、task.add 仍可写入，且未校验 expectedEpoch，违反“原实例退出/停止或移交后旧身份不能再写、所有写入校验当前身份+代号”。

修改点：lib/live/roles.js 新增统一写入口守卫 _assertInstanceWritable，activate / scope.bind / rename / task.add / task.update / run.record 统一拒绝已退出、待改派或 writeRevokedAt 实例（409 roles.instance-revoked）并校验 expectedEpoch（409 roles.stale-owner）；replace 在幂等重放分支后同样拒绝被撤销身份与过期代号；lib/live/handoff-package.test.js 新增回归测试覆盖旧身份各写入动作拒绝、过期代号拒绝与当前代号成功写入。

验证：node --test lib/live/handoff-package.test.js lib/live/roles.test.js 27/27；node --test lib/store.test.js lib/live/*.test.js 2509/2509；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run types、npm run check:js、node scripts/render-check.mjs、node scripts/check-method.mjs 均通过。

### 修复统一决定守卫的已提交重放与节点动作崩溃对账

背景：独立复核发现：validation.import 已提交请求在契约修订/被测版本前进后重放被误判过期并写入 stale；workflow.node 在领域写入后、决定记录写入前崩溃时，对账误判 absent 并删除 pending，导致同键重试永久 409。

修改点：goals.js 的 validation.import 对已提交请求改为校验并返回首次落盘记录（保留签名校验结果），不重跑当前快照校验，并在重放时补回历史崩溃孤儿的记录索引；workflow.node 节点状态改动与决定记录改为经 workflow-store.js 的 commitRecord 在单次串行写内落盘（新增 applyNodePatch 供事务内复用），对账要求记录已在索引中，并对旧版本已写领域缺记录的 pending 按节点更新证据补写决定记录后返回首次回执。新增两个回归测试覆盖两处场景。

验证：node --test lib/live/*.test.js 2495/2495；unified-request-hardening.test.js 7/7；语法、构建、key、方法包与文档检查见工单报告。

### A0-A 旧 HTTP 工单运行、发布、修订、关卡、回答、恢复与运行核对受控写代理

背景：独立内核兼容入口此前只代理旧工单创建/验收/忽略/停止/自动化与部分目标、工作流动作；旧面板的 `run`/`publish`/`revision`/`gate`/`answer`/`resume`/`acknowledge-run` 仍被 409 拒绝，无法在迁移目录上登记运行意图、人工关卡决定、回答重跑或未确认运行核对，同时不能启动内嵌 Engine、执行外部副作用或改写迁移快照。

修改点：`lib/orchestration/legacy-http.js` 扩展受控旧写白名单，校验七条路由的字段白名单与 `route`/未知字段覆盖，由显式 `requestId`/`actionId` 或 route+ticketId+规范化 payload 的 SHA-256 摘要生成动作键，新登记返回 202、同内容重放 200 `replayed`/`unchanged`、同键异内容 409 `KERNEL_LEGACY_ACTION_CONFLICT`，未知工单 404，字段/覆盖 400，状态守卫 409 并带结构化字段。`lib/orchestration/legacy-runtime.js` 新增受 `withRuntimeLock` 保护的 `legacyTicketWrite`，把意图/决定/审计与工单变更同次原子写入运行副本 `live-state.json` 的 `legacyHttpIntents` 账本（回放查找先于状态守卫，重启可回放）；`run`/`publish`/`revision`、`gate release|retry`、`answer`、`resume` 校验旧前置状态后把工单推进 `queued` 待旧执行器或 `advance-legacy` 消费并由 `legacy-settle` 回写；`gate stop` 仅记录人工停止决定并置 `failed`；`answer` 追加 `answers`、删除 `pendingQuestion` 并记录重跑意图；`resume` 校验 `interrupted`/`stopped` 运行、`runId` 与 `canResume!==false`；`acknowledge-run` 仅写 `links.runChecks` 与 `run-check` 活动，不改 `runs`/工单状态/中断历史；未核对中断运行保持 409 待核对后放行。不启动内嵌 Engine、不执行 git/模型/命令/工作树/推送、不创建根目录旧文件、`legacy/state` 快照字节不变；不改 `client/src`、i18n 或构建产物，不升 `package.json` 版本、不改 `CHANGELOG.md`。同步更新 `docs/plans/a0/storage-slice.md`、`docs/ac-orch-progress.md` 并新增本碎片。

验证：`lib/live/legacy-http-write.test.js` 新增 3 项并更新既有未支持路由断言，覆盖七条路由合法 202/重放 200、未知字段与 `route` 覆盖 400、未知工单 404、忙碌/终态/未就绪守卫 409、`requestId`/内容幂等、同键异内容 409、重启后重放、`legacy-settle` 回写、gate 三种决定、answer 重跑、resume 可恢复性、acknowledge-run 审计且不改 `runs`、快照不变、无内嵌 Engine 文件与插件鉴权边界；`lib/live/legacy-compat.test.js` 同步更新。`node --test lib/live/*.test.js` Host 2365/2365、`node --test scripts/release.test.mjs` 12/12、`node scripts/render-check.mjs` 通过、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs` 均通过。

### 交接包只读展示与渲染回归：绑定、恢复上下文、额度占用、无法核对缺口与旧版空态

背景：实例替换、协调者替换与同工单新 Run 交接卡需要展示可核验的持久交接包；此前只读视图缺少列表展开（发现/决定/未决/证据）、字段级过期/缺失就地报错与旧版空态断言，且含 undefined 字段的包摘要经 JSON 持久化后会误报摘要不符。

修改点：新增 client/src/handoff-package.js 只读交接包组件与字段级错误文案映射，接入实例交接卡、协调者交接卡与任务交接卡；修复展开按钮的 i18n 传参，展示版本/摘要、额度占用、无法核对项与可折叠技术详情（长摘要可换行）；交接包摘要/内容指纹先做 JSON 归一化，保证持久化前后一致；scripts/render-check.mjs 增加交接包版本摘要、缺口、折叠字段、发现/决定/未决/证据、旧版空态与过期就地报错断言，lib/live/handoff-package.test.js 增加摘要往返回归。

验证：node --test lib/live/*.test.js 2506/2506；node scripts/render-check.mjs 899 项断言通过、0 失败；node scripts/build-client.mjs --check 通过；node scripts/check-keys.mjs 通过；npm run check:js 通过；node scripts/check-method.mjs 通过。

### 旧 HTTP 工作流签收与验证导入补齐类型、规格漂移与跨请求复用守卫

背景：旧 HTTP 兼容入口的 `workflow.accept` 与 `workflow.validation.import` 已具备受控写代理，但仍有三个边界缺口：`expectedRevision` 接受数组等非标量值经 `Number()` 强制转换后可能误签收；验证导入未校验运行副本 `specDrift` 与 `goal.specs.digest` 相对契约规格摘要的漂移；跨 `requestId` 复用同 ID 同内容记录时新批次元数据未记录原件的实际请求归属，导致后续重放被误判为批次原件不符。

修改点：`lib/orchestration/legacy-runtime.js` 的 `workflow.accept` 仅接受数字或非空数字字符串作为 `expectedRevision`，拒绝数组、对象、布尔等类型；`workflow.validation.import` 在整批校验前拒绝 `ledger.specDrift` 或 `goal.specs.digest` 与契约 `specDigest` 不符的过期请求（409，零写入）。`lib/orchestration/legacy-records.js` 的 `recordBatches` 对正常归属本请求的成员保持 `{index,id,digest}` 形状，对复用自其他请求或无请求标记的同 ID 同内容原件额外记录 `originRequestId`/`originRequestIndex`，供重放时核对原件真实归属与固定摘要。`lib/live/legacy-http-write.test.js` 新增 3 项回归覆盖类型守卫、规格漂移与跨请求同 ID 复用/混合批次重放。不升 `package.json` 版本、不改 `CHANGELOG.md`、不改客户端与内嵌行为。

验证：`node --test lib/live/legacy-http-write.test.js` 28/28 通过（新增 3 项先红后绿）；全量 Host 套件、发布工具、渲染检查与完整 gates 结果见交付报告。docs/ac-orch-progress.md、docs/handoff.md、docs/plans/a0/storage-slice.md 同步记录本次加固。

### 旧 HTTP 验证导入按显式批次元数据拒绝缺件或损坏成员重放

背景：`workflow.validation.import` 对同一 `requestId` 的重放原先只从可读原件重建批次集合；当批次中某条原件缺失、不可解析，重放缩短批次时会按剩余可读原件误判为完整批次并返回 200，未做到损坏/缺件 409 且零写入。

修改点：`lib/orchestration/legacy-records.js` 新增 `legacyRecordBatchOf`/`legacyRecordBatchEntry`/`indexLegacyRecordBatch`，在台账 `state.json` 的 `recordBatches` 显式保存每个请求批次的成员数、顺序、ID 与固定摘要；`lib/orchestration/legacy-runtime.js` 的 `workflow.validation.import` 先扫描记录完整性并拒绝任何非孤儿可修复的缺失、不可读、索引不符或批次元数据不合法，再逐条重读批次成员原件校验 `requestId`/`requestIndex`/摘要/索引一致（缺失或不可解析均 409 `KERNEL_LEGACY_RECORD_CORRUPT` 零写入），最后才比对请求批次的条数与内容（缩短/扩展/内容变化 409 `KERNEL_LEGACY_RECORD_CONFLICT` 零写入）；成功导入或显式孤儿修复后原子写入批次元数据，完整同内容重放保持状态与原件字节/时间不变。`workflow.accept` 语义、插件路由鉴权、客户端、版本号与 `CHANGELOG.md` 均未改。

验证：`lib/live/legacy-http-write.test.js` 新增“完整导入→删除或损坏成员原件→原批/缩短批重放”回归（含删除原件与索引、篡改批次元数据场景），25 项全部通过；`node --test lib/live/legacy-http-write.test.js` 25/25、`node --test lib/store.test.js lib/live/*.test.js` Host 2375/2375 通过。

### 配置预览高风险路由文案与 Bot 节点名快照完整性修复

背景：UC-CONFIG-PREVIEW 复核发现两处遗漏：设置页高风险确认块把路由/工作器的原始对象直接填入 `{from}`/`{to}`，渲染为 `[object Object]`；历史快照只把 `nodeRoles`/`stageRoles` 当作用户节点名映射，`nodeBots`/`stageBots` 中名为 `tokenizer`、`secret-review` 的节点会被脱敏规则误删，导致快照与恢复不一致。

修改点：
- `lib/live/config-impact.js`：导出 `formatRouting`/`formatWorkers`，复用影响预览的同一格式化文案。
- `client/src/settings.js`：高风险变更的 `executor.routing`/`executor.workers` 使用共享格式化函数生成可读的 `from → to`；重建 `client/index.js`。
- `lib/live/live-json.js`：将 `nodeBots`/`stageBots` 纳入不透明节点映射，节点名不再被秘密键正则误删；快照、差异与恢复保持一致，真实凭据键仍被过滤并由恢复保留当前值。
- 测试：`lib/live/config-preview.test.js` 新增 Bot 节点名快照/差异/恢复用例；`scripts/render-check.mjs` 新增高风险路由/工作器可读文案断言。

验证：Red 证据为修改前 `node --test lib/live/config-preview.test.js` 与 `node scripts/render-check.mjs` 均退出 1。修复后 `node --test lib/live/config-preview.test.js` 6/6；`node --test lib/live/*.test.js` 2474/2474；`node scripts/render-check.mjs` 通过（1 项既有 UAT 条件跳过）；`node scripts/build-client.mjs` 已重建产物，`node scripts/build-client.mjs --check`、`node --check index.js`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node --test scripts/release.test.mjs` 12/12、`node scripts/check-method.mjs` 均通过。

### 收紧只读岗位守卫判定、快照绑定与人工确认/改派入口

背景：只读守卫复核发现正常只读任务会因只读约束被误拒、自由文本写任务在只读岗位被静默放行、未匹配语义未保守转人工审阅，且人工确认/改派缺少完整快照绑定、范围/仓库兼容校验与客户端弹窗交互；协同派发未始终使用实例冻结的 effectiveBrief。需要修复这些绕过与误拦，并补齐三入口与客户端渲染回归。

修改点：`lib/live/role-guard.js` 按冻结 effectiveBrief、结构化交付与明确写指令判定，区分拒绝/未决/需审阅，补全输入快照摘要与确认适用范围（结构化写任务与 needs_review 不可确认）；`lib/live/executor.js`、`lib/live/engine.js` 与 `lib/live/workflow-run.js` 三入口统一先守卫后资源预留，协同按实例冻结 effectiveBrief workType 判定，确认/改派绑定完整输入与岗位快照并校验目标启用、可写、范围与仓库兼容，工单与改派决定均支持幂等重放与陈旧快照 409；客户端 `RoleGuardPanel` 以弹窗展示确认范围/改派范围，提供键盘 Esc、焦点返回、禁用原因与中英文文案，并重建 `client/index.js`。

验证：`node --test lib/live/role-guard.test.js`（新增至 10 项，含执行器/工作流/协同三入口无工单、无 worker、无预算/名额副作用断言与冻结 brief 回归）；`node scripts/render-check.mjs` 新增只读守卫面板渲染与交互断言；全量闸门结果见工单报告。

### 多子候选整合候选、独立复验与组合失败交付拒绝

背景：既有冻结/漂移/验证现场保护只覆盖单个候选；多个独立子候选需要在同一已批准基线上确定性地整合，并以整合候选自身身份独立复验后才能交付（UC-CANDIDATE-INTEGRATION）。

修改点：
- 新增 `lib/live/candidate-integration.js`：只接受显式批准且可解析为 commit SHA 的基线；校验 2 个及以上互异原子子候选（各自独立复验通过、当前有效且绑定基线一致）；按 `(id, commit)` 规范排序后以 `git diff | git apply --index` 在 detached 临场确定性整合，重叠路径/无法确认顺序/补丁冲突/漂移/失效分别抛稳定 code（`integration.conflict` 等）；整合候选强制 `kind=integration`、独立 `intcand_<16位摘要>` 命名空间与前缀，摘要覆盖 schemaVersion/kind/基线/有序子候选绑定（id/commit/tree/digest/来源）/结果 commit/tree；复用既有 `freezeCandidate`/`candidateDrift`；不修改单候选冻结公式。
- `lib/live/goals.js`：`refreshWorkflow` 投影 `workflow.integration`（当前/历史整合候选与拒绝审计）；`createIntegrationCandidate`（`requestId`+规范输入摘要幂等，异内容 409；失败只追加 `integration-rejection` 审计不进入候选列表）、`verifyIntegrationCandidate`（以整合候选为唯一输入创建独立 validation scene，校验前后漂移，写入 `integration-verification` 证据绑定整合候选身份并归档迟到结果）、`integrationDeliveryHold`（当前整合候选自身 passed 且未漂移才放行；失败/未验/被替代分别返回稳定 code 与中文原文）；并在 `WorkflowStore` 记录格式中放行新记录 kind。
- `lib/live/engine.js`：新增受鉴权动作 `workflow.integration.create` / `workflow.integration.verify` / `workflow.integration.history`，actor 由服务端注入；`deliveryHold` 对整合目标独立判定并要求自身复验通过，单候选既有口径保持不变。
- `client/src/cockpit.js` + `client/src/i18n.js`：验证台账内新增整合候选卡片（独立类型标记、基线/子候选来源/摘要/树、状态文字+图标、拒绝与组合失败证据、交付已阻止说明、独立复验动作与防重复/错误保留输入），中英双语词条；重建 `client/index.js`。
- 测试 `lib/live/candidate-integration.test.js` 覆盖 AC-CANDIDATE-INTEGRATION-01/02/03；文档补充 `docs/pages.md` 验证台账说明。不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：
- `node --test lib/live/candidate-integration.test.js`：7/7 通过（后续复核修复新增用例后共 10/10，见 `tkt_c9d3c51fe4c84871-candidate-integration-review-fixes.md`）
- `node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs`：见工单报告

### 旧 HTTP 兼容入口补齐工作流签收与验证记录导入受控写代理

背景：旧 HTTP 兼容入口的 `goal/:id/action` 白名单缺少 `workflow.accept` 与 `workflow.validation.import`，旧客户端对运行副本中的验证工作流签收或导入人工/外部验证记录时返回 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。需要按同一受控写代理模式补齐，保持不可变决定/原件、验收快照、幂等冲突、越权拒绝与运行副本重启持久语义。

修改点：`lib/orchestration/legacy-records.js` 增加记录目录与 `recordRefs` 对账扫描 `listLegacyRecords`（缺失/空/不符的 kind/at/digest、不可解析与未索引证据均报告为待核对，孤儿决定保持可读但不自动回填索引）、不可覆盖原子写原件 `writeLegacyRecordOriginal` 与完整索引匹配 `legacyRecordRefMatches`；`lib/orchestration/legacy-program.js` 的验证求值改用共享完整性读取并导出证据可读性探测。`lib/orchestration/legacy-runtime.js` 白名单与字段校验新增两个动作，操作者始终由服务端注入并忽略请求体 `actor`：`workflow.accept` 仅接受 `validation-only` 且含 human `accept` 节点、目标未收口/停止/排队、契约已确认、上游全部成功、无 specDrift 与不可豁免硬规则、AC 求值为 `passed`/`accepted-with-exceptions` 且 `expectedRevision`/`expectedTarget`/`expectedAcceptanceDigest` 与重算验收快照一致的签收；按 `requestId` 派生确定性决定 ID，写不可变 `accept` 决定原件，写前写后重读决定与全部验证/例外原件并校验 `recordRefs` 一一对应及完整元数据/摘要（只校验不回填），成功后更新签收节点（`outputDigest`/`decisionRefs`/`outputs`/`summary`）、台账（`completed`/`report-delivered`/`outcome`/`acceptance`）与目标（`done`/`verdict`/`report-delivered` 与条件），同请求重放复用原件并返回 `replayed`、异内容 409，决定已落盘而台账未提交时同请求补齐台账且不生成第二份签名，原件缺失/篡改/索引缺失或字段不全/未索引证据/并发变化均 409 不自动修复、不伪造回执。`workflow.validation.import` 支持 `records`/`inputs`（`records` 优先）整批复用 `validateVerification` 校验记录 ID/类型/非空合法时间、AC 与契约修订/规格摘要/目标/环境/AC 摘要绑定且不代填被测身份，整批任一错误 400 零写入；预检同 `requestId` 完整批次集合（条数/索引/内容任一处不同即 409 零写入）、同 ID 内容与冲突、索引完整元数据后逐个原子写 `workflow/<goalId>/records/<id>.json`（0600，不覆盖历史字节）并单次提交 `recordRefs`，返回 `created`/`reused` 与原件引用，同请求重放不重写原件与索引，已索引记录缺失/空/不符的 kind/at/digest 返回 409 待核对且不从原件回填，孤儿原件同内容重放补齐索引且 `created=0`，缺件/损坏/索引不符/过期绑定/签收后导入拒绝。`lib/orchestration/legacy-http.js` 更新支持动作说明；插件路由鉴权、`legacy-state` 投影与既有旧写路由不改，不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：`lib/live/legacy-http-write.test.js` 25 项覆盖签收正常/重放/冲突/字段与快照守卫/原件篡改、不完整或错配 `recordRefs` 拒绝且不回填、非工作流/模板/上游/停止/硬规则/缺件/未索引证据与崩溃重放、导入正常 `created`/`reused`/冲突/整批原子/派生 ID/孤儿补索引/缺件损坏/不完整索引拒绝、同 `requestId` 缩短/扩展批次 409 零写入、完整导入后删除或损坏成员原件及元数据篡改的原批/缩短批 409 零写入、插件路由鉴权与 peer 操作者注入与文档碎片同步；`node --test lib/live/legacy-http-write.test.js` 25/25、`node --test lib/live/legacy-program.test.js` 6/6、`node --test lib/live/*.test.js` Host 2375/2375、`node --test scripts/release.test.mjs` 12/12 通过；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs`、`node scripts/render-check.mjs` 通过（另跳过 1 项 UAT 归属夹具）。不升 `package.json` 版本、不改 `CHANGELOG.md`。

### 协同长消息原文归档分页回读，缺件或摘要不符的原件拒绝作为通过证据

背景：协同消息此前在写入前按 4000 字符截断，列表投影无法区分摘要与完整原文，也没有按需取回原文的入口；证据与结论引用原件在缺失、不可读、大小或摘要不符时缺少统一原因码，签收与结论接受可能把不完整原件当作通过依据。

修改点：`lib/live/coordination.js` 的 `addMessage` 完整持久保存原文与 `bodyMeta`/`bodyRef`，`_visible` 仅投递有界 `bodyPreview` 与 `truncated`/`bodyStatus` 标记，旧消息标记 `legacy-unverified`；新增只读 `messagePage` 按游标分页（字符与字节双上限、UTF-8 安全切分、重启可读、篡改/缺页报错），`backfillMessages` 增加游标与有界分页；`decideConclusion` 在证据未通过时追加拒绝历史并保留评估快照。`lib/live/evidence-claims.js` 新增 `inspectBinding`，区分 `evidence.missing/unreadable/size-mismatch/digest-mismatch/truncated/unbound/stale` 并阻断共识通过；`lib/live/goals.js`、`lib/live/verification.js`、`lib/live/acceptance-signature.js` 在验证投影与签收中统一核对原件存在性、可读性、大小与 sha256，异常时返回 `evidenceProblems`/稳定原因码并 409 拒绝签收；`lib/live/engine.js` 接入 `message.page`；`client/src/coordination.js` 与 `client/src/i18n.js` 增加截断标记、查看原文分页弹层、加载/错误重试/末尾状态、旧消息不可回读提示、拒绝原因与历史展示及中英词条，重建 `client/index.js`；文档补充 `docs/pages.md`。

验证：新增 `lib/live/message-archive.test.js` 覆盖长消息完整持久化与投影截断、游标分页顺序/大小上限/重启回读/篡改报错、结论拒绝历史追加、证据缺件/不可读/大小不符/摘要不符拒绝通过及签收拒绝；更新 `lib/live/api.test.js`、`lib/live/coordination.test.js` 投影断言与渲染回归断言；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node scripts/check-method.mjs`、`node --test lib/store.test.js lib/live/*.test.js`、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs` 均通过。

### 加固长消息原文分页边界、拒绝签收原子性与原文状态文案

背景：长消息原文分页在 `limit=1` 且游标/起始位置落在代理对时可能返回空页并重复游标；验收签收在核对证据前先落盘通过决定原件，失败签收会残留 `decision:'accept'` 记录；原文弹层在加载中或加载失败时仍显示“完整原文”，状态失真。

修改点：`lib/live/coordination.js` 的 `sliceMessagePage` 保证至少推进一个完整码点（代理对不拆分），`messagePage` 拒绝落在代理对中间的游标并返回稳定 400 错误；`lib/live/workflow-store.js` 新增 `commitRecord`，在同一串行事务内先校验、再写不可变原件与索引，失败不残留新原件；`lib/live/goals.js` 的 `acceptWorkflow` 改用 `commitRecord` 原子完成证据复核与签收，拒绝时不产生通过决定记录；`client/src/coordination.js` 仅在原文加载完成且到达末尾时显示“完整原文”，部分加载显示“已加载部分原文”，加载中/失败不显示完整标记，并重建 `client/index.js`。

验证：`lib/live/message-archive.test.js` 新增 `limit=1` 代理对分页推进与非法游标拒绝用例；`lib/live/goals.test.js` 强化失败签收不残留通过决定原件与崩溃孤儿恢复断言；`scripts/render-check.mjs` 新增加载中、首页部分加载、加载失败不显示“完整原文”及到末尾才显示的断言；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`、`node scripts/render-check.mjs` 均通过。

### 跨入口统一目标决定请求身份与并发竞争守卫

背景：目标决定（AC/契约确认、计划采纳/拒绝/修订、发现处理、节点动作等）此前分别依赖各入口的请求编号与进程内锁，群回复、面板与 API 对同一决定缺少统一身份与跨进程串行边界；同键异内容、跨目标或过期快照的拒绝留痕不统一，双入口并发需要保证只生效一次。

修改点：新增 `lib/live/decision-lock.js`（stateDir 级跨进程文件锁与进程内队列，过期/死进程回收）和 `lib/live/decision-request.js`（统一请求身份 `{version, goalId, action, snapshot, contentDigest, requestKey}`、规范化语义摘要排除操作者/来源/传输元数据、共享登记 `decision-requests.json`、同键重放/409 冲突/跨目标与伪造目标拒绝、拒绝留痕到 stale-decision）；`lib/live/goals.js` 的 AC 确认、契约/候选确认、节点改派/重试、发现处理、例外、签收接入守卫并保留无 requestId 旧调用兼容与原件重放校验；`lib/live/engine.js` 的计划决定（采纳/拒绝/修订）与群/面板入口收口到同一守卫，计划副作用不重复；补充中英文 `reason.decision.*` 文案并重建 `client/index.js`；在 `docs/reference/goal-contract.md` 记录统一身份、串行边界与错误语义。

验证：`node --test lib/live/*.test.js` 2487/2487 通过（新增 `lib/live/unified-request.test.js` 6 项覆盖统一身份、幂等重放、异内容/过期快照 409 留痕、跨目标与伪造目标、双入口及跨进程并发、计划副作用不重复）；`npm run check:js`、`npm run types`、`node --check index.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 均通过。

### 收口跨后端桥协调者替换的接手校验与认证 actor 实例绑定

背景：跨后端执行桥复核发现协调者替换直接调用协同 `replaceCoordinator`，绕过 `acceptHandoff` 的权限、预算、
预留、幂等回执与计费校验；普通协同消息仍可自选已有 `fromInstanceId` 获得 verified origin，缺少认证 actor
到实例的绑定与跨 peer 冒充反例。

修改点：
- `lib/live/engine.js`：`replaceCollaborationCoordinator` 在切换前调用 `loadHandoffPackage`（透传
  `payload.bridge`、`runId`）走完整 `acceptHandoff` 校验；失败回滚交接加载回执、bridge 接手回执/计费、角色
  变更与交接包，重试幂等只计费一次。新增 `_actorForPeer` 与 `_assertInstanceActorBinding`，普通
  `message.add`、`bridge.exchange-evidence`、`bridge.tool-downgrade` 校验实例 `createdBy` 与认证 actor
  绑定；认证 peer 无绑定实例不得落 operator/verified 来源。目标、实例、协同、计划采纳/修订与任务派单方法透传
  `peer`。
- `lib/live/cross-backend-bridge.js`：新增 `rollbackHandoff` 回滚未提交的接手回执与计费。
- `lib/live/handoff-package.js`：新增 `removeReceipt` 回滚未提交的持久加载回执。
- `lib/live/roles.js`：新增 `restoreInstances`，重放分支接手失败时恢复继任/前任实例快照（含所有权纪元与写撤销刻），
  保证同 `requestId` 重试不被陈旧纪元拒绝。
- `index.js`：目标、实例、协同写路由透传认证 `peer`。
- `lib/live/cross-backend-bridge-wiring.test.js`：补协调者替换越权/篡改预算拒绝、失败原子回滚与重试幂等计费
  反例、重放分支接手失败回滚与重试案例，跨 peer/未认证冒用 `fromInstanceId` 拒绝与本人成功案例，以及真实 HTTP
  路由透传 peer 的冒充反例。
- `docs/cross-backend-bridge.md` 同步替换接手与 actor 绑定规则。

验证：`node --test lib/live/cross-backend-bridge-wiring.test.js lib/live/cross-backend-bridge.test.js
lib/live/roles.test.js lib/live/handoff-package.test.js lib/live/coordination.test.js lib/live/wait-cycle.test.js
lib/live/api.test.js` 175/175 通过；全量 `node --test lib/store.test.js lib/live/*.test.js` 2556/2556 通过；
`npm run check:js`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 通过。

### 协同成员定向消息、按接收者分态回执与乱序/失败恢复

背景：协同成员交流此前只支持广播式记录与单一 status，无法指定接收实例、追踪按接收者的投递与处理状态，也缺少乱序去重、缺失补读、投递失败重试幂等与回应证据关联。本改动实现 `docs/specs/use-cases/fix-targeted-message.md`（UC-TARGETED-MESSAGE）的定向投递、分态回执、恢复与面板追溯，不改变既有观察/提问/回答/冲突/解决与建议流程；被测版本未确认。

修改点：`lib/live/coordination.js` 扩展消息 schema：新增 `toInstanceId`、`taskId`、`expectedAction`、`evidenceRefs`、`snapshot{seq,planRevision,taskSnapshot}`、`actionResult`、`replyTo`/`replyIds`，按接收者独立维护 `receipts`（`deliveryStatus`、`deliveredAt`、`readAt`、`repliedAt`、`resolvedAt`、`lastDeliveryError`、`deliveryAttempts`、`retryable`），状态只前进不倒退且 resolved 与 replied 独立；旧消息读取时归一化并保留旧字段。消息按协同 `seq` 升序去重排序，`clientId` 在协同内幂等，同 `clientId` 异载荷抛 `coordination.message-client-conflict`；`_visible` 输出缺失序号区间 `messageGaps`；新增 `markMessageRead`、`recordDeliveryOutcome`、`backfillMessages`（按区间返回且不重复已有消息），`resolveMessage` 支持 `instanceId` 校验接收者，回应原子校验接收实例身份、证据非空、期望动作需 result，写入回应并推进原消息回执 `replied`/`resolved`，原消息仍可追溯。`lib/live/engine.js` 在 `addCollaborationMessage` 校验发送方/接收实例存在、有效、同目标范围且任务属于当前计划，跨目标/未知实例/空接收者拒绝并在事件中留痕（不含正文）；新增 `_deliverTargetedMessage` 与 `readCollaborationMessage`、`retryCollaborationMessage`、`listCollaborationMessages`、`backfillCollaborationMessages`，投递失败记录原因可重试，重试成功仅首次产生状态变更、事件与自动唤醒；新增 `message.list`/`message.read`/`message.retry`/`message.backfill` 协同动作。`client/src/coordination.js` 协同视图新增接收实例选择、期望动作、证据引用、版本快照提示；消息行展示接收实例（同岗不同实例以名称+ID 区分）、任务、期望动作、证据引用、版本快照、回应关联跳转、缺省不臆造的 delivered/read/replied/resolved 分态与时间、投递失败原因与重试、标记已读、缺失序号区间补读、长文本展开及回应弹窗（证据/期望动作结果/同时解决）；`client/src/i18n.js` 补充 8 条新 Host reason code 中英文文案，`scripts/render-check.mjs` 增加定向消息夹具与 7 项 AC-TARGETED-MESSAGE-03 断言；重建 `client/index.js`，不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：`node --test lib/live/coordination.test.js lib/live/api.test.js` 115/115 通过（AC-TARGETED-MESSAGE-01/02 定向投递、拒绝留痕、分态时间、乱序去重、补读、失败重试幂等、回应关联更新原状态，含 `message.retry` API 路由幂等不重复投递）；`node --test lib/live/*.test.js` Host 2400/2400 通过；`node --test --test-name-pattern "AC-TARGETED-MESSAGE" lib/live/coordination.test.js` 红测对旧 Host 源失败 2 项后转绿；`node scripts/render-check.mjs` 红测对旧客户端源失败 8/808 后转绿（新 7 项 AC-TARGETED-MESSAGE-03 断言通过，退出码 0，仅跳过既有 UAT 归属 1 项）；`node --check index.js`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs` 通过。

### 整合候选基线改绑失效守卫与失败详情可访问性

背景：独立复核发现契约基线改绑后旧整合候选仍可在投影中显示为当前通过，且复验、子候选校验、交付绑定缺少与当前 `contract.target` 的一致性核对；整合候选失败详情也缺少 `aria-live` 状态播报与带 `aria-expanded` 的可展开原生按钮。

修改点：
- `lib/live/goals.js`：新增整合基线规范化与一致性校验助手；`confirmWorkflowTarget` 在基线改绑时标记旧整合候选为 `stale`；`integrationViewOf` 将基线或子候选 `baseSha` 不匹配当前契约的候选投影为已过期；`_integrationChildCheck` 校验 `child.baseSha` 且排除整合自身验证记录；`createIntegrationCandidate` 拒绝基线不一致的子候选；`verifyIntegrationCandidate` 在复验前（含幂等重放）与复验收尾核对当前基线与已批准契约，变化后写入失败检查、原因与证据；`integrationDeliveryHold` 在放行前核对候选/子候选基线与 `contract.target`，漂移一律返回 `engine.delivery-integration-drift`。
- `lib/live/engine.js`：`bindIntegrationDelivery` 在改动交付工作树前校验候选与子候选基线仍匹配当前已批准契约，旧基线候选直接拒绝。
- `client/src/cockpit.js`：整合候选状态区使用 `role="status"`/`aria-live="polite"` 播报；过期状态中英双语展示并禁用复验；失败详情默认收起，由带 `aria-expanded`/`aria-controls` 的原生按钮展开/折叠失败检查与证据，交付阻止说明保持 `role="alert"`；重建 `client/index.js`。
- 测试与文档：`lib/live/candidate-integration.test.js` 增加基线改绑与复验期间改绑的失败测试；`scripts/render-check.mjs` 增加 `aria-live`、失败详情展开/收起的可访问性断言；更新 `docs/pages.md`。

验证：
- `node --test lib/live/candidate-integration.test.js`：14/14 通过
- `node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`：通过（render-check 920 项）

### 配置预览计数同源、恢复前影响预览与岗位名脱敏修复

背景：UC-CONFIG-PREVIEW 复核发现：仓库编辑弹窗的高风险确认块未复用保存前影响列表；客户端预览按工单阶段计数而 Host 按活跃 Run 计数，历史快照与保存前预览不一致；恢复旧快照前没有影响预览；缺少新运行使用新生效值与在跑任务保留快照的集成断言；秘密键正则误伤 nodeRoles/stageRoles 中名为 tokenizer/secret-review 的节点。

修改点：
- `lib/live/live-json.js`：`nodeRoles`/`stageRoles` 作为不透明映射处理，秘密键正则不再误伤节点名，快照与差异保留这些岗位；新增只读 `previewRestoreLiveConfig`，与恢复共用目标解析与影响预览；旧快照缺容器时仍保留当前凭据指针（`secretLeaves`）。
- `lib/live/engine.js`、`index.js`、`client/src/live-model.js`：新增恢复前影响预览接口（`POST engine/settings/history/:id/preview`，不改写文件）；`status.load.activeRuns` 与保存/恢复的 `previewContext().running` 同源。
- `client/src/settings.js`、`i18n.js`、`style.js`：预览优先使用 `load.activeRuns`；仓库编辑高风险确认块同时渲染共享影响列表；历史行「恢复」先展开同源影响预览并确认，取消不写入；预览错误 `role=alert`，补齐中英文文案。
- 测试：`config-preview.test.js` 覆盖节点名脱敏、恢复预览只读与一致性、旧快照回退；`engine.test.js` 断言 `activeRuns` 与恢复预览/恢复计数一致；`executor.test.js` 集成断言在跑 Run 保留原快照、新 Run 使用新生效值；`render-check.mjs` 覆盖高风险同源列表、恢复预览交互与错误态。

验证：Red 证据 `node --test lib/live/config-preview.test.js lib/live/engine.test.js && node scripts/render-check.mjs` 在基线退出 1。实现后：`node --test lib/live/*.test.js` 2473/2473（含 `config-preview.test.js` 5/5、`engine.test.js` 165/165、`executor.test.js` 新增集成用例）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 通过（新增 8 项断言，1 项既有 UAT 条件跳过）；`node scripts/build-client.mjs` 已重建 `client/index.js`；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run check:js`、`npm run types`、`node scripts/check-method.mjs` 均通过。

### 补齐互等解除的计划修订授权、恢复幂等、未知核对与面板冲突/损坏态

背景：复核发现互等解除的改派/打破依赖/终止未完全复用计划修订授权、必需任务与在飞守卫；恢复 outbox 缺少锁与持久幂等，resume 未推进恢复，unknown 无核对入口；面板缺少引用链接、禁用原因、409 冲突与台账损坏失败关闭展示。

修改点：coordination/engine 补齐解除快照与计划版本校验、必需任务/在飞守卫、outbox 串行锁与重启幂等、resume 恢复推进及 unknown 核对 `wait.reconcile`；面板新增任务/实例/工单/消息引用入口、禁用原因明示与本地化、陈旧冲突重载及损坏台账告警；补充并发/重启/陈旧/权限/防伪造测试与 render-check 断言；重建 client/index.js。

验证：node --test lib/live/*.test.js 2406/2406；node --test lib/live/wait-cycle.test.js 6/6；node scripts/render-check.mjs 退出码 0；build-client --check、check-keys、check-method、check:js、node --check index.js 通过。

### 引擎停止等待在途现场队列恢复，避免测试清理竞态

背景：`refresh()`/`start()` 以 `void flushPromotedSites()` 触发后台现场队列恢复，测试清理在后台仍持有
`sites.lock` 时删除临时 stateDir，偶发 `ENOTEMPTY` 导致 Host tests 在 CI 失败（AC-LOAD-REPLAY-03 回归）。

修改点：`Engine.stop()` 返回在途 `flushPromotedSites` 的收敛 Promise（无在途任务时立即完成，调用方可选 `await`）；
`engine.test.js` 补「stop 等待在途现场队列恢复」回归用例并等待 stop 后再清理；`i18n-engine-status.test.js`
在删除临时目录前 `await engine.stop()`。不改业务语义，不改客户端。

验证：`node --test --test-name-pattern "stop waits for an in-flight" lib/live/engine.test.js` 通过；
`node --test lib/live/i18n-engine-status.test.js` 连续 15 次通过；完整 Host 测试 2535/2535 通过，配置/类型/文档/渲染/
发布工具闸门均通过。

### 修复依赖互等环改派失败、部分 obsolete 副作用与同请求重放不续跑

背景：复核发现依赖互等环把改派投影为可用但新计划必然因依赖成环失败；改派继任任务换 key 后其它任务 dependsOn 悬空；提案失败前旧实例任务已被标 obsolete；同 requestId 重放不重试 failed outbox，解除与一次性恢复无法完成。

修改点：coordination 增加计划依赖环检测，依赖互等时投影禁用改派并以 409 拒绝且不落决定；engine 改派继任任务沿用旧任务 key 作为新任务 key 以重连依赖，旧任务 obsolete 移到新计划提案成功之后执行；解除路由同 requestId 重放继续执行未完成 outbox，unknown 步骤作为顺序屏障不盲重试；补齐中英文禁用原因词条与 render-check 断言，新增回归测试并重建 client。

验证：node --test lib/live/wait-cycle.test.js 11/11。

### 收紧结构化 report 的只读守卫放行并补齐常见写任务识别

背景：复核发现只读岗位收到 `deliverable=report`、`structured=true` 的任务时，若标题/描述为“把接口对接一下 / 对接登录接口 / 登录问题要改 / 接入支付接口 / 上线新版本 / integrate the login API / apply the patch / drop the old column”等常见写任务，会凭 `structuredTask`/`readIntent` 直接放行；未分类文本同样可能静默放行。

修改点：`lib/live/role-guard.js` 扩展中英文写指令与变更语气模式（对接/接入/上线/升级/“要改”与 integrate/apply/drop 等），任务字段逐条分类，任何未分类文本不再因结构化 report 或单字段 readIntent 放行而转 `role_guard_review_required`；可写/中性岗位的 report 放行同样要求字段全部已分类。`lib/live/role-guard.test.js` 新增两组断言覆盖 8 条写任务在 title/body/description 的双向场景与未分类文本等待审阅。

验证：`node --test lib/live/role-guard.test.js` 18/18；`node --test lib/live/*.test.js` 2429/2429；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs` 均通过（未改 client/src，无需重建 client/index.js）。

### 独立内核目标访问授权变更入口

背景：独立内核迁移目录的目标读取权限此前只能手工改运行副本策略文件，缺少持单控制者锁的授权变更命令、操作者归因与不可变审计；根目录旧 Engine 文件被内核存储拒绝，坏策略/账本需失败关闭且不能破坏迁移快照与现有 HTTP 404/403/503 边界。

修改点：新增共享纯规则 `lib/goal-access-policy.js`（严格 v1 校验、规范 JSON/SHA-256、`goals` 与可选 `requiredTaskCancellers` 去重排序、未知字段与非法 peer 拒绝、64 KiB 上限），`lib/live/goal-access.js` 改为复用同一解析并保持缺策略认证边界、坏策略 503、未授权 404、全局 403 与 `canCancelRequiredTask` 语义。新增 `lib/orchestration/access-policy.js`：`KernelControl.accessShow/accessSet` 与 `scripts/kernel-control.mjs access-show|access-set /abs/policy.json` 在单控制者锁与迁移/回滚守卫下读写有效策略，输入严格为 `{operator,reason,policy}` 且操作者与原因必填，输入文件先以 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 打开并由 `fstat` 校验绝对路径/非符号链接/普通文件/属主/不可他人写，再以固定 64 KiB+1 字节缓冲循环读取（FIFO 不阻塞，增长竞态仍拒绝超限）；`requiredTaskCancellers` 省略继承当前策略、显式 `{}` 清空。实际变更才按需装配私有运行副本并只写 `legacy/runtime/state/goal-access.json`（0600，临时文件+fsync+原子替换），不写根目录旧文件也不改 `legacy/state` 快照；规范策略相同幂等且不增审计、不装配副本。追加式不可变审计账本 `goal-access-ledger.json` 记录 revision/时间/操作者/原因/前后摘要/前条摘要/自身摘要，提交日志 `.goal-access-journal.json` 按“日志落盘→替换策略→替换账本→删除日志”提交并在下次锁内恢复或返回 `KERNEL_ACCESS_RECOVERY_REQUIRED` 失败关闭；新增错误码 `KERNEL_ACCESS_INPUT_INVALID`/`KERNEL_ACCESS_POLICY_CORRUPT`/`KERNEL_ACCESS_LEDGER_CORRUPT`/`KERNEL_ACCESS_SHADOWED`/`KERNEL_ACCESS_RECOVERY_REQUIRED`，未迁移/回滚/锁占用沿用既有内核错误，根目录有效策略遮蔽时 show 报告实际来源而 set 拒绝写入。插件 HTTP 与重启保持不改业务路由、schema 或客户端；`docs/plans/a0/storage-slice.md` 与 `docs/ac-orch-progress.md` 补对应说明，不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：新增 `lib/live/kernel-access.test.js` 6 项覆盖授予/收紧/恢复、`requiredTaskCancellers` 继承/清空、规范幂等与审计不增、审计字段与不可变回读、坏输入与不安全文件拒绝、锁/关闭句柄/未迁移/回滚/根遮蔽/坏策略/坏账本/日志崩溃恢复、迁移目录插件路由即时生效/撤权/坏策略 503/重启保持、快照与 manifest 未变及文档检查；`node --test lib/live/*.test.js` 2333/2333、`node --test scripts/release.test.mjs` 12/12、`node scripts/render-check.mjs` 791 项通过（另跳过 1 项 UAT 归属夹具），语法/构建一致性/词条/类型/checkJs/文档/方法检查通过。

### 收口跨后端执行桥的权威身份、交接校验与可访问性

背景：跨后端执行桥复核发现任务包身份仍信任 payload 自报、`reconcile` 用了错误的预留键、默认交接包跳过
核心校验且可按 run 重复计费、工具降级使用未入账任务包与错误错误码，以及降级确认/错误聚焦/对话框键盘
可达性缺少生产断言。

修改点：
- `lib/live/engine.js` 身份来源只取服务端登记的任务包与权威 run/instance/role 记录，普通协同消息也写入
  `origin` 并拒绝声明伪造身份；`reconcile` 改用 `attempt.reservationId`；`loadHandoffPackage` 强制走
  `acceptHandoff` 校验默认交接包，重复加载同摘要/同 run 幂等、异 run 返回冲突；工具降级要求任务包已入账且
  权限为子集，确认码统一为 `bridge.tool.downgrade-confirm`。
- `index.js`/`lib/live/decision-request.js` 身份黑名单补 `instanceId`/`runId`，仅对既有的读回执/列表类
  协同动作保留 `instanceId` 成员寻址；`lib/live/executor.js` 移除不存在的工具清单注入并修正降级错误码；
  `lib/live/roles.js` 生成持久交接包时写入默认权限与预算预留上下文。
- `client/src/bridge.js` 将降级确认与显式核对拆为独立 `role=dialog`（焦点陷阱、Escape 关闭并还原焦点），
  未确认前不提交，错误出现后聚焦首个可操作控件（加载错误聚焦重试）；`scripts/render-check.mjs` 补相应断言。
- `docs/cross-backend-bridge.md` 同步校验、接手与可访问性语义。

验证：`node --test lib/store.test.js lib/live/*.test.js` Host 2553/2553；桥接单测与生产接线测试 14/14；
`node scripts/render-check.mjs` 通过；`node --check index.js`、`build-client.mjs --check`、`check-keys.mjs`、
`npm run check:js` 均通过。

### 换版失效与迟到归档补齐 Engine 守卫、共享归档与客户端 409 交互

背景：复核发现迟到协同消息未经过 stale 守卫且 stale 时仍按成功返回；GoalStore 与 CoordinationStore 各自持有归档实例导致写入丢失且 API 筛选不全；首次确认 target 即产生失效事实与阻塞待办；绑定候选未递增契约 revision；迟到验证导入返回 400；客户端协同侧缺少 stale 归档与 409 交互。

修改点：`lib/live/stale-decision.js` 按归档文件路径共享同一 `StaleDecisionArchive` 实例与写入队列；`lib/live/engine.js` 将 `message.add` 显式版本绑定接入 stale 守卫（含仅旧 target），迟到消息只归档并返回 409、不写拒绝事件不改当前状态，`coordination/stale-decisions` 路由补全 scope/goal/target/inputKind/requestId/messageId/status/versionKey/planId/planRevision/contractRevision 筛选；`lib/live/coordination.js` 计划决定/回复/消息的旧 target 同样归档 409；`lib/live/goals.js` 首次确认不生成失效事实、`bindWorkflowCandidate` 递增 revision、迟到验证导入返回 409；`client/src/coordination.js` 增加只读迟到归档表（>3 条折叠、aria-expanded、长 ID 换行）、失效摘要与 409 交互（保留草稿、清除旧勾选、禁用提交、刷新后聚焦 role=alert、手动重试），补齐中英文 i18n 与 render-check 断言，重建 `client/index.js`。

验证：`node --test lib/live/*.test.js` 2449/2449 通过；`node scripts/render-check.mjs` 852 项通过、0 失败；`node scripts/check-keys.mjs` 通过；`node scripts/build-client.mjs --check` 通过；`npm run check:js` 通过；`node scripts/check-method.mjs` 通过。

### 假设与反证绑定原件版本，缺少实验证据的共识保守拒绝

背景：协同结论包与工作流报告此前依赖自述与任务完成情况，缺少可核对的原件版本绑定与逐项验证，无法区分假设、观察、已证实与反证，容易在无实验支持时自动验收并关闭协同。

修改点：新增 `lib/live/evidence-claims.js`（主张规范化、原件 sha256/字节/时间/目标/责任方/实例绑定、原件失效与缺失派生、验证台账逐项校验、可区分假设的实验建议）；`lib/live/coordination.js` 消息/结论接入结构化主张与证据绑定，`submitConclusion`/`decideConclusion`/`closureFacts` 以独立验证台账与新鲜绑定为准，未就绪时保持未决或建议并返回实验建议，不写 accepted/closed；`lib/live/engine.js` 提供 `goals.evaluateEvidence` 只读台账；`lib/live/workflow-run.js` 校验节点报告结构化主张，`lib/live/collab-handoff.js` 只交接证据校验通过的已接受结论；`client/src/coordination.js` 与 `client/src/i18n.js` 增加主张表单、逐项校验、失效/缺失与实验建议展示（中英文），并重建 `client/index.js`；更新 `docs/pages.md` 与渲染断言。

复核修复：报告与协同提交强制校验假设/反证/已证实的提交实例、目标、验证责任方与显式原件摘要/字节/时间，缺项、空证据或伪造拒绝；验证台账适配与协同转接强制校验 goalId/planId/planRevision/target；已验收结论在读取与交接时按当前原件、计划、目标重新求值；补齐 14 个原因码中英文文案并重建客户端；render-check 的固定等待按 0.35 缩放以在 180 秒预算内完成全部断言。

验证：新增 `lib/live/evidence-claims.test.js` 覆盖绑定、双方来源、篡改与缺失失效、无实验/无台账保守拒绝、有效台账通过、实验建议与报告校验；补充 `lib/live/coordination.test.js` 自动验收/收口阻断用例；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node --test lib/store.test.js lib/live/*.test.js`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 均通过。

### 待办按阻塞影响与等待时长排序，支持单项置顶与合并提醒

背景：待办板原先只按目标分组展示，缺少确定性的注意力优先级、人工置顶入口；多条待决定事项只能逐条通知，容易刷屏且提醒已读/关闭与决定授权边界不清。

修改点：Host 为目标/inbox 待办投影补充稳定 `impact` 与 `since`（保留旧投影回退与 `needsHuman` 判定），新增独立原子台账 `lib/live/attention-pins.js` 与 `POST engine/attention/pin` 幂等置顶接口；`lib/live/notify.js`/`lib/live/outbox.js` 按决定聚合提醒、逐决定保留来源状态与原路径、以批次/决定键幂等去重，新增只改提醒态的 `POST engine/notification/:id/read|close`。客户端 `buildAttentionGroups` 按置顶 → 阻塞影响 → 等待时长 → 稳定键码点序排序，拆分待办行打开按钮与置顶兄弟按钮（`aria-pressed`、焦点可见），展示排序依据、影响层级与合并提醒卡片，补齐中英文词条与窄屏/长文本样式；同步更新 `docs/pages.md`、`scripts/render-check.mjs` 并重建 `client/index.js`。

验证：`node --test lib/store.test.js lib/live/*.test.js` 2479/2479 通过（新增 `lib/live/attention-priority.test.js` 5 项及 goals-attention/inbox 断言）；`node scripts/render-check.mjs` 883 项通过 1 项跳过（含 AC-ATTENTION-PRIORITY 排序依据、置顶 API 重排、无障碍、合并提醒只读与中英文断言）；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run check:js` 通过。

### 协同普通只读修订的观察轮次与只提示

背景：协同允许普通只读修订反复进入待采纳，需要按目标观察轮次并在达到可配置阈值时只提示一次，同时明确提示不构成授权、不自动采纳。

修改点：Host 在 `coordination.json` 新增可选 `observations`（schema 1 兼容），按目标与 ordinary 类别幂等计数、阈值只生成一次 prompt/`plan.observation` 事件并持久化；采纳/拒绝/替代关闭提示且不改计数与策略；新增 `observation.read`/`observation.ignore` 动作与惰性超时，均只更新提示状态。`workflow.coordination.observationThreshold` 默认 3（repos 归一化 + live-json 校验）。Host 在协同视图与目标摘要暴露只读 `observation`（含确定性差异与影响摘要）。客户端新增待采纳计划观察卡（轮次/阈值、差异/影响、仅提示徽标、已读/忽略按钮与中英文词条）、目标页观察标记及事件词条；旧数据/旧 Host 缺字段回退隐藏。补 docs/pages.md 说明与 client 构建产物。

验证：Host 测试 2397/2397 通过（含新增观察 5 项与配置归一化断言）；render-check 801/801 通过；build-client --check、check-keys、types、check:js、release 测试与 check-method 均通过。

### 补全按需岗位生命周期：草案随采纳发布与幂等复用、在用影响预览与版本冻结

背景：按需生成的岗位草案、重复内容复用、计划拒绝后的零副作用，以及停用/移除/新版本对在用实例与历史任务的影响边界此前缺少完整实现与验证。

修改点：`lib/live/roles.js` 草案来源/计费字段与未知用量、createRole 规范化摘要复用（仅 active/draft 自定义岗位，旧 Bot 不参与）、影响投影逐条任务与版本预览冻结说明、disable/remove 并发 `expectedVersion` 校验与计费确认幂等；`lib/live/coordination.js` 提案 `requestId`+摘要幂等与重启冲突；`lib/live/engine.js` 协调者采纳发布/计费确认、拒绝零发布与失败清理；客户端岗位库影响/预览弹窗与协同待采纳卡展示来源、复用、消耗、受影响任务与冻结提示，并补中英文案；补充 `lib/live/roles.test.js`、`lib/live/coordination.test.js` 与 `scripts/render-check.mjs` 断言，更新 `docs/pages.md`。

验证：`node --test lib/live/roles.test.js lib/live/coordination.test.js` 全绿；`node --test lib/live/*.test.js` 2539/2539 通过；`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs` 通过（本碎片提交前由执行器闸门复跑）。

### 整合候选依赖引导测试在登录 shell 重置 PATH 后仍保留 Node 路径

背景：`lib/live/candidate-integration.test.js` 的 pnpm shim 通过 `BASH_ENV` 在登录 shell 读完 profile 后前置 shim 目录，但 Ubuntu runner 的 profile 可能重置 PATH，导致后续前端闸门里的 `node -e ...` 找不到 Node（exit 127）；本地 mock PATH 测试未覆盖这一层，表现为 CI `test (22)` 失败。

修改点：
- `BASH_ENV` 同时前置 `binDir` 与 `dirname(process.execPath)`，确保无宿主 pnpm 且登录 profile 重置 PATH 时，pnpm 走测试 shim、Node 仍可执行；不修改生产代码。
- 断言保持：`bootstrap:pnpm`/`gate:frontend` 通过，shim 参数日志为 `install --frozen-lockfile`。

验证：
- Red：`env -i PATH=/usr/bin:/bin HOME=/tmp/tkt_8c04-redhome /tmp/node22official/bin/node --test --test-name-pattern "default verifier runs executor dependency bootstrap" lib/live/candidate-integration.test.js` 修复前 `gate:frontend` 失败 `exit=127`，退出码 1（日志 `/tmp/tkt_8c04-red.log`）。
- Green：同一模拟 profile 重置 PATH 的命令通过；另在无 pnpm 的 `PATH` 下 Node 22 运行 `node --test lib/live/candidate-integration.test.js` 14/14 通过。

### 定向消息补同协同成员校验与接收者身份强制

背景：定向消息评审发现同目标但属于其他协同的实例仍可作为发送方或接收者，且 `message.resolve`/`message.retry` 在缺失 `instanceId` 时默认按接收者处理，发送方可越权推进接收者回执为 resolved；面板解决定向消息时也未携带身份。本改动收紧同协同成员边界与接收者身份校验，不改变既有观察/提问/回答/冲突/解决与建议流程。

修改点：`lib/live/engine.js` 在 `addCollaborationMessage` 对 `fromInstanceId` 与 `toInstanceId` 增加 `scope.collaborationId === collabId` 校验，跨协同（含同目标不同协同）拒绝并记录脱敏拒绝事件，错误码 `coordination.message-member-outside-collaboration`；`_deliverTargetedMessage` 增加 `collaboration-mismatch` 失败原因，实例被改绑到其他协同后重试投递失败且保持可重试；`retryCollaborationMessage` 要求显式 `instanceId` 且等于接收实例，不再回退默认接收者。`lib/live/coordination.js` 的 `resolveMessage` 对定向消息要求显式 `instanceId` 且等于 `toInstanceId`，缺失或发送方/第三方身份均抛 `coordination.message-reader-mismatch` 且不改变状态。`client/src/coordination.js` 的 `resolveMessage` 解决定向消息时携带 `toInstanceId` 作为 `instanceId`；`client/src/i18n.js` 补 `coordination.message-member-outside-collaboration` 中英文 reason 文案；重建 `client/index.js`，不升版本、不改 `CHANGELOG.md`。

验证：`node --test --test-name-pattern "AC-TARGETED-MESSAGE" lib/live/coordination.test.js` 红测 2/2 失败（同目标跨协同实例被接受、缺失身份 retry/resolve 被接受）后转绿 2/2；`node scripts/render-check.mjs` 红测 1/809 失败（定向解决未携带 instanceId）后转绿；新增断言覆盖跨协同发送/接收/双向拒绝与脱敏留痕、缺失身份与发送方越权解决不改变状态、缺失身份补投拒绝、改绑跨协同补投失败 `collaboration-mismatch` 并恢复后可重试、面板解决定向消息携带接收实例身份。

### 整合候选验证证据绑定冻结候选与权威工单来源并防伪子候选

背景：G-000087 第 8 轮复核发现生产 gate/fullVerify/autonomous 验证记录缺少 `candidate` 身份与 `ticketId`/`source` 来源，`eligibleChildren` 依赖 `record.candidate` 导致真实目标无可选子候选，`_integrationChildCheck` 退化为按 target commit 匹配且信任调用方传入的来源，被替代子候选可通过伪造或省略 source 通过校验；相关测试只使用人工记录，且 `lib/live/i18n-engine-status.test.js` 清理临时目录偶发 `ENOTEMPTY`。

修改点：
- `lib/live/verification.js`：新增候选身份/权威工单来源的归一化、校验与解析 helper；`validateVerification` 支持 `requireBinding`，绑定记录必须携带完整 `candidate`（id/commit/tree/digest/baseSha）、`ticketId`、`source={kind:'ticket',id,ticketId,goalId}` 且 `target===candidate.commit`；部分/非法字段拒绝，三项全缺的旧记录仅保留 AC 求值兼容（`legacy-unbound`）；`normalizeVerification` 保留绑定字段并纳入整条记录摘要。
- `lib/live/gate-evidence.js`、`lib/live/workflow-run.js`：`recordGateAcEvidence`、`fullVerify`、`autoVerifyAcs` 只从权威冻结候选与工单台账派生身份/来源（忽略入参），候选与节点/工单/契约目标不一致或工单缺失即失败且 0 写入；全部记录校验通过后经 `WorkflowStore.appendRecords` 单次原子批量追加。
- `lib/live/workflow-store.js`：新增 `exclusive` 排他事务（锁内重读台账、嵌套写复用同一锁）与 `appendRecords` 原子批量追加（同 id 幂等/异内容 409，写失败删除本批文件并恢复索引/状态）。
- `lib/live/goals.js`、`lib/live/candidate-integration.js`：`integrationViewOf` 的 `eligibleChildren` 只从落盘 bound 记录构造并复制来源，`_integrationChildCheck` 校验落盘 candidate 身份、请求来源一致性、权威工单存在/目标归属、被替代/撤销、全部 AC 最新通过、git 树/候选摘要/候选 id 漂移；`createIntegrationCandidate` 在排他事务内复检并原子提交候选与拒绝审计；新增 `childBindingDrift`。
- 测试改用真实验证记录生产者并补反例（新增 `lib/live/integration-evidence.test.js`），更新既有集成/工作流/闸门/autonomous/executor 夹具；`lib/live/i18n-engine-status.test.js` 在加载前替换后台入口为同步桩、跟踪 `ensureClient` 并在删除临时目录前停止全部引擎与等待在途任务。
- `docs/pages.md` 补绑定与防伪说明；不改客户端、不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：`node --test lib/live/integration-evidence.test.js`（新测试在 HEAD 生产代码上 Red 失败，实现后通过）；`node --test lib/live/i18n-engine-status.test.js` 连续 30 次通过；`node --test lib/live/*.test.js` 2575/2575 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node --check index.js`、`build-client.mjs --check`、`check-keys.mjs`、`npm run types`、`npm run check:js`、`render-check.mjs`、`check-method.mjs` 均通过（render-check 另有 1 项既有 SKIPPED）。

### 跨后端桥任务包校验强制要求 digest 必填

背景：复核发现 `validateTaskPackage` 的必填字段检查跳过了 `digest`，缺少 digest 的任务包会被判为合法，
违反 schemaVersion=1 必填字段与“缺字段默认拒绝”契约。

修改点：
- `lib/live/cross-backend-bridge.js`：`fieldErrors` 对 `REQUIRED_FIELDS` 仅豁免 `schemaVersion`（由版本检查单独
  拒绝），缺失/为 null 的 `digest` 报 `missing-field`；空串/非字符串报 `invalid-field`，摘要不符仍报
  `digest-mismatch`。
- `lib/live/cross-backend-bridge.test.js`：新增“缺少或非法 digest 的任务包默认拒绝且不落账”反例测试，逐字段
  删除全部必填字段断言拒绝，并验证缺 digest 的任务包在 `exchangeEvidence` 与 `recordAttempt` 生产入口均被
  409 拒绝且不落消息/尝试。
- `docs/cross-backend-bridge.md`：必填字段清单补全 `digest`。

验证：`node --test lib/live/cross-backend-bridge.test.js lib/live/cross-backend-bridge-wiring.test.js` 18/18 通过。

### 补齐只读守卫对后置动词与“把”字写指令及结构化 report 写描述的判定

背景：第三轮复核发现只读守卫对“把登录问题修复一下 / 把代码改了 / 把测试补一下 / 把样式更新为蓝色”等后置动词或“把”字写任务缺少识别，结构化 report 夹带写描述时仍可能走 report+readIntent/structuredTask 放行路径。

修改点：`lib/live/role-guard.js` 扩展中文写指令模式，覆盖“把…动词”与“对象+动词+补语/时态”后置表达及常见变更动词，歧义与未分类变更语气统一归入 `role_guard_review_required`，写任务在标题/正文仍按 `role_guard_readonly_write` 拒绝、在临时提示/说明中转未决；收紧英文变更语气匹配避免误伤工作流节点标识 `implement`，并保留结构化 report 任务无写信号时正常放行。`lib/live/role-guard.test.js` 新增后置动词、“把”字写指令、结构化 report 夹带写描述与中英文未分类变更语气断言共 1 项（16 项全过），补齐 sanitize 回归覆盖。

验证：`node --test lib/live/role-guard.test.js` 16/16；`node --test lib/live/*.test.js` 2427/2427；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs` 均通过（未改 client/src，无需重建 client/index.js）。

### 计划/候选换版后旧输入失效与迟到决定归档（UC-STALE-DECISION）

背景：计划修订被替代、契约 revision/target 变化或候选切换后，旧版批准/回应/验证输入/任务引用未统一失效并通知，迟到消息与决定也缺少 stale 归档，旧回应可能被误认为可授权新版本。

修改点：新增 `lib/live/stale-decision.js`（版本信封、共享版本守卫、失效事实键、追加型 `stale-decisions.json` 归档）；goals/workflow/coordination 写动作接入共享守卫，旧 revision/target 返回 409 并落拒绝记录、零业务副作用；换版在所属台账原子写入失效事实与 outbox，inbox 幂等派生「需要你」待办；迟到计划决定/消息/验证导入只归档不应用，同键重放幂等、不同内容拒绝；工作流区与协同详情投影失效摘要与只读迟到归档，客户端 409 保留草稿并清除旧版本可提交状态；补中英文 i18n 与 render-check 断言。

验证：Host 全量 `node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs` 均通过（见工单报告）。

### 未确认 worker 退出的人工核对与结算入口

背景：工作流尝试的 worker Run 退出未确认（`exitConfirmed=false` 或 interrupted/unknown/lost）时，预留保持 `unknown` 继续占用名额，节点停在 `waiting-external`（`run-interrupted`），后继不推进也不自动重放；此前只能等待迟到确认自动恢复，没有操作者显式核对并人工结算/释放的入口。

修改点：`lib/live/workflow-store.js` 新增共享纯约束 `reconcileAttemptInState`、`WorkflowStore.reconcileAttempt` 与 `runReconcileSnapshotOf`，仅允许核对 `unknown` 的 worker 预留为 `consumed`（保持并结算既有用量，缺失用量仍记未知，不伪造 0）或 `released`（归还 `agentRuns` 名额、移除 token 占用并清除用量标记），写入不可变 `runReconciliation`（决定引用、结论、操作者、时间、原因与原 unknown 快照），同决定引用幂等、另一决定拒绝、`reserved`/非 `unknown`/程序槽位/过期快照拒绝，`released` 后同键可重新预留并清除当前核对标记，`consumed` 后同运行禁止重新预留或自动重放，迟到确认不二次结算；停在 `run-interrupted` 的节点回到 `pending`、台账 `waiting` 回 `active`，持久化校验接受 `runReconciliation`。`lib/live/goals.js` 新增 `reconcileWorkflowRunSlot`（必填校验、修订/目标/快照守卫、目标与台账状态守卫、落记录前复用 `attemptOwnerProblem`/`runOwnershipProblem` 校验节点/工单/Run/目标归属绑定并拒绝错配槽位且不写状态、`requestId` 幂等与冲突（先按 `requestId` 读既有决定并对同内容补索引/回放、异内容拒绝，再做槽位归属/状态/快照守卫，`released` 后改派或显式重试同请求仍回放）、不可变决定记录 `run-slot-reconcile` 与原件索引回读、崩溃后同请求补结算、`goals.run-slot-*` 错误码），`refreshWorkflow` 投影新增 `unknownRunSlots`（id、节点、工单、Run、原因与快照）；`lib/live/engine.js` 新增目标动作 `workflow.reconcile-run` 并注入服务端操作者；`WorkflowStore.reconcileAttempt` 仅在核对成功落账时清理 `accountingHolds`，任何拒绝或持久化异常都保留内存与持久占用且不写状态；`consumed` 核对写入一次性待重判标记（绑定本次预留/决定/节点/工单/Run），`lib/live/workflow-run.js` 与 `lib/orchestration/legacy-runtime.js` 仅消费一次、下一拍按事实重判并停在 `run-interrupted`（不自动重放），之后操作者显式 `workflow.retry` 开新尝试，`released` 后下一拍重新派发。`client/src/cockpit.js` 在验证台账列出未知运行预留并提供「核对运行槽位」弹窗（中英文案、必填依据 ≤500 字、失败保留输入与同一 requestId 重试、回执与刷新），`client/src/i18n.js` 补错误码，重建客户端产物；`docs/pages.md` 同步说明。

验证：新增台账与共享约束、Engine/API 动作与投影、面板渲染断言；补 `accountingHolds` 拒绝/异常保留与成功清理、内嵌/独立显式重试新尝试、节点/工单/Run 归属错配拒绝且不落记录回归；`node --test lib/live/*.test.js` 2323/2323、`node --test scripts/release.test.mjs` 12/12、`node scripts/render-check.mjs` 791 项检查通过（另跳过 1 项 UAT 归属夹具，0 失败）、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs` 与 proto 校验通过；不升 `package.json` 版本、不改 `CHANGELOG.md`。

### 协同 target 守卫改用当前契约目标，旧目标决定/消息 409 归档

背景：复核发现协同写入口把请求 target 与 `collab.goalId` 比较，而非与当前契约/候选 target 比较；导致当前 target 被误拒、旧 target 被误放行，且协同响应/计划错误路径缺少目标版本归档测试。

修改点：`CoordinationStore` 支持注入 `targetOfGoal`，`lib/live/engine.js` 以当前工作流契约 target 绑定；计划决定/回复、消息、等待恢复的 target 守卫与 stale 归档均以当前契约 target 对照请求 target，归档记录原/当前 target 与 `contract-changed` 原因；`adoptPlan`/`rejectPlan` 与 Engine 面板计划动作透传 target；补协同单测与 Engine 协同目标守卫集成测试（当前 target 生效、旧 target 409 归档且业务状态不变、重放幂等）。

验证：`node --test lib/live/*.test.js` 2451/2451 通过；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`、`node scripts/check-method.mjs`、`node --test scripts/release.test.mjs` 均通过。

### 整合子候选权威工单校验改为 fail-closed 并补反例测试

背景：G-000087 第 8 轮复核指出 `_integrationChildCheck` 对权威工单的校验 fail-open：工单 `id`/`goalId`/`workflow.goalId`/`workflow.nodeId` 缺失时被放行，也未核对 `workflow.nodeId` 是否对应实施节点，导致被篡改或伪造来源的子候选可通过准入。

修改点：
- `lib/live/goals.js`：`_integrationChildCheck` 强制目标 id、实施节点存在，且 `ticket.id===ticketId`、`ticket.goalId===goalId`、`ticket.workflow.goalId===goalId`、`ticket.workflow.nodeId===实施节点 id`；任一缺失或不一致返回 `integration.child-source-unknown`。
- `lib/live/integration-evidence.test.js`：补 `id`/`goalId`/`workflow`/`workflow.goalId`/`nodeId` 缺失、错配及实施节点缺失的反例断言。
- `docs/pages.md`：文档明确权威工单字段的 fail-closed 规则。

验证：新增反例在修复前 Red（`node --test lib/live/integration-evidence.test.js` 退出 1，输出见 `/tmp/tkt_a68df5fd0b5648c4-red.log`）；修复后 `node --test lib/live/integration-evidence.test.js lib/live/candidate-integration.test.js` 18/18 通过，`node --test lib/live/i18n-engine-status.test.js` 5/5 通过。

### 修复互等解除恢复顺序，补齐 unknown outbox 核对闭环与并发/重启测试

背景：复核发现 unknown 终止步骤后 resume 被提前标记 done、wait.reconcile 完成后不再推进恢复；解除决定与 outbox 执行之间缺少统一串行锁与唯一键守卫；面板缺少 unknown outbox 与 `wait.reconcile` 核对入口，测试未覆盖并发、重启 pending/failed 续跑与 API peer 防伪造。

修改点：engine 将解除决定与 outbox 执行、核对与恢复推进纳入同一协同锁；outbox 恢复按序执行，unknown/failed 后续步骤保持 pending，核对后继续推进剩余步骤；coordination 拒绝重复决定 ID/outbox key 并校验台账引用；面板新增恢复步骤列表、unknown 退出未确认提示、核对弹窗与 aria-live 回执/失败告警及中英文词条；补并发解除、重启续跑、核对后恢复、API 操作者防伪造测试与 render-check 断言；重建 client/index.js。

验证：node --test lib/live/wait-cycle.test.js 9/9；node scripts/render-check.mjs 退出码 0；build-client --check、check-keys、check:js 通过。

### 现场归属恢复、队列晋升与只读现场边界修正

背景：只读任务与同现场写任务需要严格的持久现场归属；独立复核发现 reconcile 重放会重复派单、晋升不校验工单状态、损坏台账被投影为空、释放失败仍清理现场、未绑定实例的 report 任务伪造归属等问题。

修改点：`site-ownership.js` 重放 reconcile 返回 `promoted:null` 且不重复晋升；升级带 `accept` 过滤与队列退回/清理能力；`engine.js` 晋升时过滤停止/暂停/失效工单，派发前保留 pending 并在拒绝或暂停时幂等释放/退回，重启恢复与核对联动只派发一次；`goals.js` 透传现场投影 `readProblem`/`available:false`，新增 `workflow.reconcile-site` 动作及中英文词条；`executor.js` 所有 report 任务使用独立只读现场，缺少真实实例时拒绝派发，写任务保持既有工单实例兼容，release 失败保留现场转 unknown；`client/src/i18n.js` 补齐 `executor.site-instance-missing` 与 `site.ledger-unreadable` 并重建 `client/index.js`。

验证：`node --test lib/live/site-ownership.test.js lib/live/write-serialization.test.js` 17/17；`node --test lib/live/*.test.js` 2526/2526；`node scripts/build-client.mjs --check` 通过；`node scripts/check-keys.mjs` 通过；`npm run check:js` 通过；`node scripts/render-check.mjs` 通过；`node scripts/check-method.mjs` 4/4。

### 跨后端受控执行桥与证据交换（UC-CROSS-BACKEND-BRIDGE）

背景：DSH 与 CLI 后端交换证据、调整计划、工具缺失降级、取消/未知退出与换后端接手缺少联合受控路径，容易越权或重复计费。

修改点：新增 `lib/live/cross-backend-bridge.js`（任务包校验/摘要、来源绑定证据交换、工具策略、unknown 占位与显式核对、交接接手权限/预算/幂等计费）与 durable 台账；接入 `executor.js` 派单前校验与退出未知占位、`coordination.js` 消息 origin 版本落账、`engine.js` 普通协同消息与桥动作的来源/目标防伪及只读视图、交接加载的接手核对；新增 `client/src/bridge.js` 桥视图与 zh/en 文案（含网络权限 none 文案修正）并重建 `client/index.js`；补 `docs/cross-backend-bridge.md`、生产接线反例测试与渲染可访问性断言。

验证：`node --test lib/live/*.test.js` 2552/2552 通过（含 `cross-backend-bridge.test.js` 与 `cross-backend-bridge-wiring.test.js`）；`npm run check:js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`（920 项断言）、`node scripts/check-method.mjs` 均通过。

### 整合候选复核修复：子候选逐 AC 核对最新验证与独立复验复用依赖引导

背景：复核发现整合候选子候选准入使用单个通配槽位记录最新验证，后到的部分 AC 通过会覆盖先前 AC 的失败/撤销；默认整合复验未复用 executor 的依赖引导，前端闸门在无 node_modules 的全新验证现场失败（UC-CANDIDATE-INTEGRATION）。

修改点：
- `lib/live/goals.js`：`_integrationChildCheck` 按契约每个 AC 记录其最新验证记录（不再使用 `*` 通配槽位），要求缺失的 AC 覆盖仍报 `integration.child-scope-incomplete`，任一 AC 最新记录失败/撤销/被替代即拒绝整合与交付；默认整合复验器在仓库闸门前调用 `runGateBootstrap`，在前端闸门存在时执行 `pnpm install --frozen-lockfile` 并记录 `bootstrap:pnpm` 检查，引导失败保存失败证据并跳过后续闸门。
- `lib/live/executor.js`：导出 `runGateBootstrap` 供整合候选独立复验器复用。
- `lib/live/candidate-integration.test.js`：新增部分 AC 通过不掩盖先前失败记录与默认复验器先执行依赖引导再跑前端闸门两项回归断言（12/12）。
- `docs/pages.md`：补充逐 AC 最新验证核对与整合复验依赖引导说明。

验证：
- Red 证据：/tmp/tkt_b138d835748e45c1-red.log（新测试在修复前失败，12 项中 2 项失败）
- `node --test lib/live/candidate-integration.test.js`：12/12 通过
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run -s types`、`npm run -s check:js` 通过
- `node --test lib/live/*.test.js`：2538/2538 通过；`node scripts/check-docs.mjs`、`node scripts/check-method.mjs`、`node scripts/render-check.mjs` 通过

### 补齐只读岗位守卫的自由文本/修订判定、人工确认复算与改派入口语义

背景：第二轮复核发现只读守卫会把常见自由文本写任务与结构化 report 中的写描述静默放行，ticket.revisions/answers/workflowBrief 进入 worker 输入却未纳入守卫快照与确认清洗范围，人工确认未按当前冻结说明复算快照，工作流确认缺少岗位快照校验，中性岗位写任务被放行且改派范围/目标过滤语义不一致，确认回执读取的忽略冲突点位置有误。

修改点：`lib/live/role-guard.js` 扩展中英文写指令模式（补上/修复问题/合计行等）并把 revisions/answers/workflowBrief 纳入任务输入与快照摘要，新增共享 `ticketGuardInputsFromTicket`，中性岗位遇写任务不再放行；`lib/live/executor.js`、`lib/live/engine.js`、`lib/live/workflow-run.js` 统一使用完整快照字段，工单/协同/工作流确认按当前冻结 effectiveBrief 与输入重算 digest 并校验岗位快照，修订或岗位变化后返回 409，工单改派读取 `collaboration.collaborationId`，协同交付按完整可写语义判定，确认后清洗 revisions/answers/workflowBrief 再交给 worker；`engine.instancesView` 附加 writable 标记；客户端 `RoleGuardPanel` 按完整可写语义过滤改派目标并优先使用服务端 writable 标记，确认回执从 guard.ignoredConflictPoints 读取，已重建 `client/index.js`。

验证：`node --test lib/live/role-guard.test.js` 15/15；`node scripts/render-check.mjs` 新增中性/只读约束目标过滤与回执断言；其余闸门结果见工单报告。

### 群内计划决定回复协议与双入口竞争

背景：待采纳计划修订此前只能在面板采纳/拒绝，Octo 群内没有统一的计划决定回复协议与请求身份，群与面板并发决定、重复投递与拒绝路径缺少权威约束。

修改点：新增 `lib/live/plan-reply.js` 纯函数协议（`PL-XXXX` 稳定码、编号/稳定码+必填修订 `rN`+动作+理由解析、歧义与来源可信引用/转发字段识别、通知与回执文案）；`lib/live/coordination.js` 新增统一 `decidePlan`/`preflightPlanDecision`/`auditPlanReply`/`markPlanReceipt`，维护不可变 `planDecisions`、请求身份/消息身份幂等与异输入 409、首条有效决定竞争、`revision-requested` 语义与回执状态，保留旧 `adoptPlan`/`rejectPlan` 兼容；`lib/live/engine.js` 将 `candidateOfSync`/`candidateOf` 的 raw/payload 引用转发字段保留至 `handlePlanReplyCommand`，新增 `plan.revise` 与 Octo 直发命令处理（先于 intake、可信字段鉴权、目标群绑定、缺 rN/旧修订拒绝、通用拒绝回执、回执独立投递），新提案在绑定群发送 `renderPlanNotice` 通知，面板/群/自动采纳/等待链与恢复共享同一提交锁与前置校验，输家无实例/任务副作用；`index.js` 冲突错误透传 `planDecision`；`client/src/coordination.js` 待采纳卡新增「要求修改」（必填理由、长文本换行）、三动作提交锁定、requestId 持久化、冲突决定者/时间提示与 `aria-live=polite` 结果播报，补中英文词条并重建 `client/index.js`；同步 `docs/pages.md` 与测试。

验证：见 PR 检查（`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`npm run check:js`、`npm run types`）。

### 旧执行器结果回写登记运行归属与用量

背景：独立内核兼容路径结算预算时要求运行属于当前工单并从运行记录读取用量；此前 `legacy-settle` 不能登记归属或用量，真实旧执行器回写会被保守拒结算或冻结。

修改点：`lib/orchestration/legacy-runtime.js` 的 `normalizeSettlementOutcome` 接受可选 `usage`/`worker.usage`（snake_case 与 camelCase 等价字段，非负安全整数、非法/未知/别名冲突 400 拒绝，双来源规范化一致），`settleLegacyTicketLocked` 与注入执行器分支按 `runId` 创建或匹配运行归属后把用量写入运行副本 `live-state.json` 的 `runs[].worker.usage`，已有运行仅补空 `ticketId` 且拒绝跨工单/目标/节点归属冲突，终态幂等比较纳入用量，ticket 与 run 同次原子落盘；缺失用量不写用量、保持 `usageReported:false` 未知语义，兼容推进继续按共享归属与单次计量结算，运行缺失或归属不符停 `waiting-external`（`run-owner-mismatch`）且不采纳外部用量。`lib/live/legacy-runtime.test.js` 与 `lib/live/shared-constraints.test.js` 补回写归属/用量/缺失/非法/冲突/重放/重启/迟到确认/归属拒绝回归。

验证：新增 4 项 AC 回归；`node --test lib/live/*.test.js` 2382/2382、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过；不改客户端、不升版本、不改 `CHANGELOG.md`。

### 交接包跨台账回滚收敛与同工单新 Run 恢复闭环

背景：复核发现协调者替换在跨 roles/coordination 失败时可能遗留旧身份已退出与孤儿交接包，同 requestId 重试会重复创建继任实例；同工单新 Run 继任只绑定 packageRef，未从交接包加载恢复上下文、未决项与余额占用。

修改点：RoleStore 增加未提交包清理、旧实例快照回滚、未提交继任实例移除与冲突保护，instanceAction 失败时清理未提交交接包；Engine.replaceCollaborationCoordinator 识别已提交替换的同 requestId 重放并复用继任与包，替换或创建任一步失败时回滚旧身份/继任实例并仅在回滚成功时清理未提交包，失败回滚保留包供重放收敛；executor 同工单新 Run 生成包后调用 loadHandoffPackage 恢复，持久化 run/ticket.handoffRestored 并将绑定、任务上下文、未决项、发现、决定、证据、原预算预留引用与“无法核对”缺口注入 worker 上下文；补充中英文 roles.replace-conflict reason 文案并重建 client/index.js；新增复核回归测试覆盖跨台账失败回滚、同 requestId 重试单实例收敛、已退出旧协调者重放、角色保存失败无半包与 executor 恢复闭环。

验证：node --test lib/live/handoff-package.test.js 13/13；node --test lib/live/coordination.test.js lib/live/roles.test.js 67/67；node --test lib/store.test.js lib/live/*.test.js 2508/2508；npm run types、npm run check:js、node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、node scripts/check-method.mjs、node --test scripts/release.test.mjs（12/12）、node scripts/render-check.mjs 均通过。

### 只读任务并行与写任务现场排队隔离

背景：只读任务曾可能复用实施工作树，同现场写任务缺少派发前的持久归属校验与排队，异常退出后占用不可核对。

修改点：新增 `lib/live/site-ownership.js` 持久现场归属台账（跨进程锁、claim/queue/release/promote/recover/reconcile、快照与 requestId 幂等、unknown 保留现场不自动覆盖）；执行器写任务准备前原子 claim/排队，只读任务使用独立 detached 只读现场（`candidate.js` `createReadonlySite` + 清单），记录工单/实例/分支/基线/模式/尝试；引擎启动恢复与队列晋升去重派发；目标投影增加只读 `sites`、`workflow.reconcile-site` 核对动作；驾驶舱验证台账新增现场归属表、等待队列、unknown 核对弹窗及中英文文案，`render-check` 增加归属/排队/unknown/空态/不可用/双语断言；同步 `docs/pages.md`。

验证：`node --test lib/live/site-ownership.test.js lib/live/write-serialization.test.js` 8/8；全量 `node --test lib/live/*.test.js` 2517/2517；`node scripts/check-keys.mjs` OK（2419 literal keys、1585 shared keys、878 Host reason codes）；`npm run check:js` 通过；`node scripts/check-method.mjs` 4/4；`node scripts/build-client.mjs --check` 通过；`node scripts/render-check.mjs` 912/912（新增现场归属断言，0 失败）。

### 持久交接包：可核验快照、继任恢复、缺口标注与旧身份写隔离

背景：实例替换/继任、协调者替换与同工单新 Run 接手需要可核验的持久交接，避免上下文、未决项与预算占用在交接中丢失或重复计费。

修改点：新增 lib/live/handoff-package.js（schema v1 校验、canonical SHA-256 摘要、append-only 幂等存储、字段级新鲜度与 gap 推导）；RoleStore replace 生成/绑定 handoffPackageRef、按幂等请求键重放、撤销旧实例写权并拒绝旧身份/过期代号写入；Engine 增加 handoffAuthorities、generateHandoffPackage、loadHandoffPackage（仅凭包+权威快照恢复并标缺口、重复加载幂等、不重复占用预算），协调者替换转发幂等键与 expected 并保留包引用；index.js 增加只读交接包查询与加载路由；客户端实例交接卡、协调者交接与任务交接卡展示包版本/摘要与旧版空态，补充中英文 reason 文案。

验证：node --test lib/live/handoff-package.test.js 6/6；key 检查、types、check:js 与 Host 全量测试闸门通过。

### 整合候选复核修复：独立复核节点与自动复验、交付绑定路径、子候选替代校验与闸门同口径

背景：复核发现整合候选缺少生产路径的绑定独立复核节点/自动复验与交付链绑定，默认复验器闸门语义与 executor 偏离，子候选被替代未校验，且原碎片前缀与测试数声明不准确（UC-CANDIDATE-INTEGRATION）。

修改点：
- `lib/live/goals.js`：创建整合候选时生成绑定其自身 `kind/id/commit/tree/digest` 的待办独立复核节点 `review-integration-<id>`；子候选有效性校验补上来源工单被替代（`status=superseded`/`supersededBy`）与验证记录被替代/撤销的拒绝；默认整合复验器直接复用 executor 的 `gateCommands`/`gateCommandFor`/`evidenceMissing`/`insideRealRoot`/`runCommand`，与 executor 同口径校验 `passChangedFiles`、`requireOutput` 与越界 `cwd`，失败检查证据照常落盘。
- `lib/live/workflow-run.js`：独立复核节点结果绑定整合候选身份；工作流循环在绑定该整合候选的独立复核节点通过后自动调用 `verifyIntegrationCandidate` 在全新现场复验；交付节点在整合候选自身复验通过后自动调用 `bindIntegrationDelivery` 将待交付工单/run/工作树指向整合候选，未通过或失败时保持交付 hold 并说明原因，单候选交付路径不变。
- `lib/live/engine.js`：新增 `Engine.bindIntegrationDelivery` 与 `workflow.integration.bind`：校验当前整合候选自身已独立复验通过、子候选有效且无漂移，重定向 held 工单/run/工作树到整合候选 commit/tree，记录 `integrationBindings` 与 `previousCandidates` 审计，同绑定重放幂等，缺候选/未验证/被替代/树漂移稳定拒绝。
- `lib/live/candidate-integration.test.js`：新增/扩展用例覆盖子候选被替代拒绝、绑定复核节点、工作流循环自动复验、默认复验器闸门同口径与交付绑定重定向/幂等（10/10）。
- 修正 `changelog.d/tkt_3f32cd3b3df94a2e-candidate-integration.md` 的整合候选前缀（`intcand_<16位摘要>`）与测试数声明；更新 `docs/pages.md` 说明新生产路径；不改客户端、不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：
- Red 证据：/tmp/tkt_c9d3c51fe4c84871-red.log（新测试跑在 HEAD 生产代码上，10 项中 5 项失败）
- `node --test lib/live/candidate-integration.test.js`：10/10 通过
- 其余闸门见工单报告

### 派发前执行只读岗位守卫，拒绝写任务并将临时说明冲突转未决

背景：只读岗位/实例收到写任务、写交付或写工作流节点时缺少统一派发前校验；临时提示词或工单说明与只读约束冲突时也会直接进入执行，存在越权改动风险。

修改点：新增 `lib/live/role-guard.js` 共享纯判定与快照/幂等模型（`allowed` / `rejected` / `pending_human` / `needs_review`，结构化错误码与冲突点）；在 `lib/live/executor.js`、`lib/live/engine.js`（协同任务派发与人工确认/改派）、`lib/live/workflow-run.js` 派发前接入守卫，先于 attempt/预算/并发槽/worker，拒绝不改派、不启动、不占名额；只读岗位写任务/写交付/写节点返回 `role_guard_readonly_write`，临时说明冲突转未决（`role_guard_prompt_conflict`），语义不确定转人工审阅（`role_guard_review_required`）；支持绑定输入与岗位快照摘要的人工确认只读继续或改派可写岗位并记录决定/活动，幂等重放与陈旧快照 409；工单详情、协同与工作流节点展示拒绝/未决状态、冲突点与操作入口，中英文案覆盖并重建 `client/index.js`。

验证：`node --test lib/live/role-guard.test.js`（新增 5 项，覆盖只读拒绝写任务/写交付/写节点、正常放行、冲突转未决与需审阅、人工确认幂等与改派、英文与标题指令识别）；全量 `node --test lib/live/*.test.js` 与客户端渲染、键覆盖、类型与 check:js 闸门见工单报告。

### 跨入口统一决定请求身份、幂等回执与并发守卫

背景：AC 确认、契约确认、计划采纳/修订/拒绝、发现处理、槽位核对、补证与验证导入等目标决定此前分散在面板、群回复与 API 入口，部分入口缺少稳定请求键、目标快照或并发串行边界；缺键/缺快照 fail-open、伪造身份未被拒绝留痕，双入口并发或崩溃后重试可能重复生效。

修改点：
- 新增 `lib/live/decision-request.js` 统一版本 1 决定身份（目标、规范动作、按动作快照、内容摘要、稳定请求键），同键同内容幂等返回首次回执，同键异内容/跨目标/伪造身份/缺键/缺快照/过期修订或旧码统一 409 并追加写 `stale-decisions.json` 归档；操作者与来源只取服务端可信上下文。
- 新增 `lib/live/decision-lock.js` 进程内队列加 `decision-requests.lock` 跨进程锁（PID 存活与超时回收、长请求不被抢占）；`decision-requests.json` 以 pending/committed 登记并在锁内对账崩溃遗留请求，已提交结果重放不重复执行副作用。
- `goals.js`、`engine.js`、`index.js` 将 AC/补证/契约/候选/例外/签收/发现/节点/槽位核对/验证导入及群回复决定统一接入守卫；`coordination.js` 计划决定通过共享守卫串行，重放不重复创建成员/任务实例；同步适配既有测试夹具与断言，新增 `unified-request-hardening.test.js` 覆盖 fail-closed、遗留入口、pending 对账、锁超时与旧码归档。
- 面板 `cockpit.js`/`coordination.js` 为同一意图保留稳定 requestId，内容或快照变化才换新键；补齐 workflow.confirm/workflow.decide 请求键、409 保留草稿并刷新核对、回执与重放（非新生效）文案；新增 `docs/unified-decision-request.md` 并在文档索引链接。

验证：`node --test lib/live/*.test.js` 2490/2490 通过；`node --test lib/live/unified-request.test.js lib/live/unified-request-hardening.test.js` 9/9 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs`、`node scripts/render-check.mjs` 均通过。

### 设置保存前影响预览、生效值快照与历史回查

背景：预算上限、协同试点与岗位/路由配置在保存前缺少影响预览，保存后也无法从历史快照回查生效值与当时的预览（UC-CONFIG-PREVIEW）。

修改点：
- 新增 `lib/live/config-impact.js` 纯函数：归一化/比较前后配置，按实际变化生成预算上限、协同试点、岗位/路由、Worker 影响行（含受影响目标、岗位、在跑数量、新运行生效范围与历史快照提示）；缺字段旧配置按默认值回退；高风险判断与预览共享输出。
- `lib/live/live-json.js`：白名单补 `executor.maxConcurrent` 与仓库 `workflow.coordination.enabled/nodeRoles/stageRoles` 校验；保存快照 schema v2 记录脱敏后的 `config`、`after`、`effective` 与 `preview`，过滤秘密字段并兼容旧历史条目；历史差异继续识别外部写入。
- `lib/live/config.js`、`engine.js`、`executor.js`、`index.js`：补齐默认值/生效值投影，保存返回生效信息，新运行使用新生效值，在跑任务保留启动快照。
- 设置页（`client/src/settings.js`）：保存栏与高风险确认块渲染同一影响预览；仓库编辑弹窗支持协同试点与岗位映射并同步展示影响/高风险确认；历史弹窗展示生效值与保存前预览，旧快照温和降级；补齐中英文文案并重建 `client/index.js`。
- 测试：新增 `lib/live/config-preview.test.js`，扩展 `scripts/render-check.mjs` 覆盖预览纯函数、高风险同步、历史回查与旧快照降级。

验证：`node --test lib/live/*.test.js` 2469/2469；`node scripts/render-check.mjs` 通过（1 项既有 UAT 条件跳过）；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run check:js`、`node scripts/check-method.mjs` 均通过。

### 协同运行中互等检测、等待链展示与受守卫解除

背景：运行中任务依赖或成员双向回应可能形成互等环，导致协调者空转唤醒或重复派单，且面板缺少定位与解除入口。

修改点：协同台账新增等待图检测（依赖边 + 未解决回应请求边）、完整等待环投影与版本快照、四类解除动作（取消等待/改派/打破依赖/终止任务）及不可变决定、幂等与冲突守卫、持久恢复 outbox；引擎在等待链存在时跳过唤醒/自动与手动派发，解除后恰好一次恢复并支持重启重放，台账损坏失败关闭；协同面板新增等待链区与解除弹窗/回执，补中英文词条、样式、render-check 断言与文档；重建 client/index.js。

验证：node --test lib/live/wait-cycle.test.js 5/5；node scripts/render-check.mjs 退出码 0；其余闸门见工单验证记录。

### 修正只读守卫的工作流 scaffold 误拒与协同改派目标执行语义

背景：复核发现工作流节点 controller 生成的 scaffold 标题/正文含写动词时会误拒只读岗位的正常调查节点；工单改派到可写实例后协同执行仍使用旧只读实例与旧 deliverable，导致目标实例无法进入执行选择或改派写任务重判失败。

修改点：`lib/live/role-guard.js` 将 scaffold 字段排除出任务文本判定（保留无任务文本的结构化报告任务放行，并使临时提示读写混合冲突可确认）；`lib/live/engine.js` 工单改派同步更新协同关联实例并清除旧实例任务引用，工单/协同改派按目标实例冻结说明或结构化 deliverable 重算守卫；`lib/live/executor.js` 优先按改派目标实例解析协同 Bot 并修正实例任务回写；`lib/live/role-guard.test.js` 补齐 scaffold 双向断言、协同任务/工单改派真实派发与执行态断言。

验证：`node --test lib/live/*.test.js` 2435/2435；`node --test lib/live/role-guard.test.js` 24/24；`node scripts/render-check.mjs`、`node scripts/check-method.mjs` 通过。

### 整合候选独立复验全范围覆盖、失败证据持久化与交付前重核

背景：UC-CANDIDATE-INTEGRATION 的多子候选整合独立复验此前未覆盖全部契约 AC、独立复核与工程/方法闸门，默认复验器失败时不落盘证据；交付守卫在放行前未重核子候选有效性与漂移，且交付对象缺失候选时放行；客户端缺少发起整合入口，冲突审计的 paths 字段展示不完整。

修改点：`lib/live/goals.js` 的默认整合复验器在全新验证现场执行仓库 gates、方法门禁、`workflow.fullVerify` 全 AC 覆盖（逐 AC 结果校验、人工 AC 需绑定当前整合候选的通过记录）与绑定当前整合候选的独立复核，所有检查（含失败）写入证据工件并在检查缺少引用时补写失败工件；`integrationDrift` 增加候选父提交/摘要与子候选摘要重算；`integrationDeliveryHold` 改为异步并在交付前重核当前候选绑定、子候选有效性、候选与子候选树/摘要漂移，缺候选不再放行；`engine.deliveryHold` 对通过自身复验的当前整合候选放行，未改变单候选语义。客户端 `client/src/cockpit.js` 增加选择子候选发起整合入口与冲突 `paths` 展示，并同步重建 `client/index.js`；新增中英文原因码与 UI 文案；`docs/pages.md` 更新为实际 `intcand_<16位>` 标识与完整行为。

验证：`node --test lib/live/candidate-integration.test.js` 7/7 通过（新增 AC-01 缺候选/重复子候选拒绝、AC-02 默认复验器全范围通过/失败证据持久化/交付前子候选失效与漂移重核）；`node scripts/build-client.mjs`、`node scripts/check-keys.mjs` 通过。

### 修复待办置顶与合并提醒的路由、键校验和决定状态同步

背景：复核发现 `POST engine/attention/pin` 与 `POST engine/notification/:id/read|close` 路由分段数判断错误导致接口不可达，置顶键只校验目标前缀未校验当前待办项，intake 决定按原动作处理或关闭工单后仍显示为待处理。

修改点：修正两处路由的 `segments.length`，并让置顶校验错误带 `httpStatus` 正确返回 400/409；`_attentionPinEligible` 通过当前目标投影校验 attention 项存在；`reminderDecisionStatus` 与 intake 事件派生读取工单终态/验收链接，使原动作处理后决定解析且不影响其余决定。补充 `lib/live/attention-priority.test.js` 覆盖路由可达、非法键拒绝、合并提醒部分处理与关闭工单后的状态同步。

验证：`node --test lib/live/attention-priority.test.js` 7/7 通过；`node --test lib/store.test.js lib/live/*.test.js` 2481/2481 通过；`node scripts/render-check.mjs`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`npm run check:js`、`node --check index.js`、`node scripts/check-method.mjs` 通过。

### 旧兼容路径程序槽位人工核对入口

背景：旧 HTTP 写代理白名单与旧兼容运行时缺少 `workflow.reconcile-program`，停在 `workflow.program-reconcile` 的旧工作流目标无法人工核对 `unknown` 程序槽位；内嵌路径已有核对动作与不可变决定记录，需要让旧兼容路径复用同一套槽位约束并补齐授权、幂等与重启语义。

修改点：`lib/live/workflow-store.js` 抽取并导出共享纯约束 `reconcileProgramSlotInState`，`WorkflowStore.reconcileProgramSlot` 委托之且行为/文案不变（仅 `unknown` 程序槽位可核对，`consumed` 确认外部动作已发生、`released` 可重新武装并清除核对标记，节点回 `pending`、台账 `waiting` 回 `active`，快照过期/`reserved`/非程序槽位/重复决定拒绝）。`lib/orchestration/legacy-runtime.js` 白名单新增 `workflow.reconcile-program`，校验 `slotId`/`outcome`/`reason`/`expectedRevision`/`expectedTarget`/`requestId` 与目标、台账、契约、槽位归属节点，写不可变决定记录 `program-slot-reconcile`（结论、原因、服务端操作者、槽位快照、契约修订/目标）与 `recordRefs` 索引并原子落盘；`requestId` 同内容幂等并修复缺失索引、异内容/记录或索引损坏 409，记录先行写入后崩溃可凭同请求恢复一次，返回完整回执；操作者由选项注入，请求体 `actor` 被忽略，直连兼容代理/CLI 回退 `local-operator`。`lib/orchestration/legacy-http.js` 透传新动作与操作者；`index.js` 从鉴权 `peer.id` 生成服务端操作者，保持原授权先于代理且不放宽其他旧动作。`lib/live/legacy-http-write.test.js` 新增旧 HTTP 写代理核对成功/幂等/冲突/索引修复/重启/守卫/consumed 禁止重预留与插件路由授权/peer 操作者覆盖测试；`lib/live/shared-constraints.test.js` 新增纯约束与内嵌/旧兼容双模式 released 重武装完成、consumed 阻塞、重启、崩溃恢复与并发互斥回归；`docs/ac-orch-progress.md` 更新 A0-A 进展与剩余缺口。

验证：`node --test lib/live/*.test.js` 2327/2327 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 792 项通过（另跳过 1 项 UAT 归属夹具）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs` 通过。不升 `package.json` 版本、不改 `CHANGELOG.md`。

### 统一跨入口目标决定请求身份、幂等与跨进程竞争守卫

背景：群回复、面板与 API 对同一目标决定各自校验、各自加进程内锁，重试或并发可能重复生效，旧快照/旧码与伪造身份缺少统一留痕与回执。

修改点：新增 lib/live/decision-request.js 统一决定身份（目标、动作、快照、内容摘要、稳定请求键）与守卫：同键同内容返回首次回执且不重复副作用，同键异内容、过期修订/target/计划修订/旧码、跨目标与伪造身份返回 409 并追加拒绝归档；新增 lib/live/decision-lock.js 提供按状态目录的跨进程文件锁，陈旧锁回收使用保险目录与 token 条件删除，避免误删新持有者锁。接入 goals.js、engine.js、coordination.js（含直接 legacy adoptPlan/rejectPlan 回退路径）与 workflow 节点动作；pending 登记在崩溃/提交失败后按领域台账对账，已写回放首次结果、未写仅执行一次、无法确认返回 decision.pending。同步中英文案、客户端冲突/已处理回执、docs/unified-decision-request.md 及浏览器回归断言。

验证：node --test lib/live/*.test.js 2493/2493；重点用例 unified-request.test.js 7/7、unified-request-hardening.test.js 5/5、coordination.test.js、octo-plan-reply.test.js 通过；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run check:js、npm run types、node scripts/check-method.mjs、node scripts/check-docs.mjs、node scripts/render-check.mjs 均通过。

### 整合候选依赖引导测试自备 pnpm shim，去除 CI 对宿主 pnpm 的依赖

背景：PR #308 的 GitHub Actions `test (22)` / `test (24)` 在无 `pnpm` 的 runner 上失败——`lib/live/candidate-integration.test.js` 的依赖引导用例直接调用宿主 `pnpm install --frozen-lockfile`，结果为 `exit 127`，而本机装有 pnpm 所以本地闸门为绿。

修改点：
- 测试临时目录生成可执行 `pnpm` shim（记录参数并创建 `node_modules`），通过 `PATH` 与 `BASH_ENV` 在登录 shell 读取 profile 后再前置该 shim 目录，避免宿主 pnpm 或 `bash -lc` 重排 PATH 影响结果；测试结束恢复 `PATH`/`BASH_ENV`。
- 断言 shim 参数日志为 `install --frozen-lockfile`，证明执行器依赖引导确实调用 shim 且随后前端闸门通过；不修改生产代码。

验证：
- Red（无 pnpm 环境）：`BASH_ENV=/tmp/tkt_fb7110aca7e145b3-redenv.sh /opt/homebrew/bin/node --test --test-name-pattern "default verifier runs executor dependency bootstrap" lib/live/candidate-integration.test.js` 修复前 `bootstrap:pnpm` 失败 `pnpm install failed (exit 127)`，退出码 1（日志 `/tmp/tkt_fb7110aca7e145b3-red.log`）。
- Green（`PATH` 仅含 node 符号链接与系统目录、无 pnpm）：`env -i PATH=/tmp/tkt_fb7110aca7e145b3-redbin:/usr/bin:/bin HOME=/tmp/tkt_fb7110aca7e145b3-emptyhome /opt/homebrew/bin/node --test lib/live/candidate-integration.test.js` 14/14 通过（日志 `/tmp/tkt_fb7110aca7e145b3-green-nopnpm.log`）。

### A0-A 旧状态迁移支持显式在飞任务接管与 unknown 占用冻结

背景：旧 Engine 状态迁移默认在存在在飞工单、开放预留、运行中唤醒或未结束实例 Run 时以 `KERNEL_MIGRATION_BLOCKED` 阻塞。真实切换需要显式接管路径，把在飞事实冻结为 `unknown` 占用而不是阻塞、重放或释放。

修改点：`preview-legacy` 在保留原阻塞项的同时输出结构化 `handoff`（`legacy-inflight-handoff.v1`，逐项类型/稳定 ID/原状态/快照摘要，并绑定 `sourceRoot` 与快照摘要）。`migrateLegacy`/`migrate-legacy --allow-inflight <file>` 仅在显式授权且提交清单与当前预览逐项一致时迁移；选项非法、清单缺项/多项/篡改/摘要不符或源已变化均拒绝且不写目标；普通无在飞迁移路径与既有错误码不变。接管清单严格校验顶层与项字段（多余/未知字段拒绝，避免成功后 verify 自报损坏），写入 `legacy/manifest.json`、迁移记录 `summary_json` 与 `verify-migration` 校验，同快照重放须同清单才幂等；空接管清单不阻断回滚，仅实际接管项构成回滚门槛。运行副本装配时把接管的工单、预留、唤醒、实例 Run 冻结为 `unknown`（保留原预算/并发份额、不自动派发/释放/伪造成功），工作流节点停 `waiting-external` 并带 `workflow.handoff-unknown`，`advance-legacy` 报告等待且重启幂等；marker 缺失时仅当运行副本仍与冻结种子逐字节一致才重装配，已含核对/结算事实时拒绝丢弃。新增受控 `reconcile-handoff <input.json>` / `KernelControl.reconcileHandoff` 入口：要求 `requestId/itemId/outcome/actor/reason` 等证据，仅核对已冻结的接管项，写不可变核对账本 `handoff-reconciliations.json`，同请求幂等、异内容或重复决定冲突；工单经既有 `legacy-settle` 结算，协调/工作流预留走既有核对并把节点放回 `pending`，唤醒与实例 Run 转终态，全部核对后恢复等待台账；不自动重放、不无证据恢复。存在接管事实时 `rollback-migration` 返回 `KERNEL_ROLLBACK_BLOCKED` 且保留快照；旧控制者仍受控制者排他锁与来源标记隔离。

验证：新增 `lib/live/legacy-inflight-handoff.test.js` 9 项（先红后绿，覆盖严格清单/空清单回滚、marker 保护、reconcile-handoff 四类恢复与冲突幂等、既有结算恢复、CLI 核对）；`node --test lib/live/legacy-inflight-handoff.test.js lib/live/legacy-runtime.test.js` 23/23；完整闸门结果见交付记录。文档补充 `docs/ac-orch-progress.md` 与 `docs/plans/a0/storage-slice.md`；不改客户端、不升版本、不改 `CHANGELOG.md`。

### 旧 roles.json 岗位与实例并入独立内核（schema 6）

背景：独立内核兼容层此前只把旧 `worker-bots.json` 映射为不可变 `legacy-bot` 岗位快照，旧 `roles.json` 的岗位定义与 Agent 实例既未并入内核表，只读投影的岗位/实例计数不完整，回滚门槛也没有计入这份兼容事实。本改动以不可变快照把迁移快照 `legacy/state/roles.json` 的岗位定义与实例按原 ID 并入内核 SQLite，不执行旧状态、不新建岗位版本或补造实例、不改写快照与运行副本、不改客户端 UI。

修改点：`lib/orchestration/migrations.js` 升 schema 到 6，新增不可变 `kernel_legacy_role_defs`（岗位 ID、名称、来源、状态、`legacyBotId`、当前版本、规范摘要、完整原始快照、来源快照摘要、导入时间）与 `kernel_legacy_instances`（实例 ID、角色与版本、目标/协同作用域、状态、冻结说明、完整原始快照、摘要、来源摘要、导入时间），并以 BEFORE INSERT（重复主键，含 `INSERT OR REPLACE`/upsert）/BEFORE UPDATE/DELETE 触发器拒绝改删与覆盖；`upgradeKernelSchema` 支持 v1–v5 显式升级到 v6，`store.js` 接受旧版本 1–5 并要求显式 `upgrade: true`。`lib/orchestration/legacy-compat.js` 严格校验 `roles.json`（`schemaVersion=1`、唯一非空 ID、岗位来源/状态/版本/摘要/草案/审计/`legacyBotId`、实例角色版本引用/作用域/状态/`effectiveBrief` 冻结说明/任务与 Run/工单引用/退出/继任），拒绝非法定义（422 `KERNEL_LEGACY_ROLES_INVALID`）且零写入；新增 `mergeLegacyRoles` 固定从已验证的 `legacy/state/roles.json` 快照读取，忽略运行副本，单事务按原 ID 合并，同内容幂等返回 existing，异内容/异版本/异摘要或与 `legacy-bot` 岗位 ID 跨来源碰撞返回 409 `KERNEL_LEGACY_ROLES_CONFLICT` 并整批回滚；缺 `roles.json` 视为空，坏 JSON/篡改快照沿用既有 503 损坏错误，读取存储行重验摘要失败以 503 `KERNEL_LEGACY_ROLES_CORRUPT` 失败关闭。只读投影 `legacyRolesView`/`legacyStateView` 合并 `legacy-bot` 与 `legacy-roles` 岗位及旧实例并逐项标记 `source`，保留 `roles`/`instances` 与既有 `snapshotRoles`/`snapshotInstances`/`mappedRoles` 形状并加法扩展 `legacyBotRoles`/`legacyRoles`/`legacyInstances` 与计数；`KernelControl.mergeLegacyRoles`、CLI `merge-legacy-roles` 与插件只读路由 `GET engine/roles|instances` 共用同源投影并映射 409/422/503（HTTP 保持既有 `roles`/`instances` 旧快照投影字段形状，加法返回 `legacyBotRoles`/`legacyRoles`/`legacyInstances` 与计数）。`lib/orchestration/legacy.js` 把新表计数纳入回滚门槛与迁移目标忙碌检查；已有内核/兼容写命令不改两表。文档更新 `docs/plans/a0/storage-slice.md` 与 `docs/ac-orch-progress.md`，不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：`node --test lib/live/legacy-compat.test.js` 37/37 通过；`node --test lib/live/*.test.js` Host 2362/2362 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 通过（另跳过 1 项 UAT 归属夹具）；`node scripts/gates.mjs` 15/15 闸门通过（含 `node --check index.js`、`scripts/build-client.mjs --check`、`scripts/check-keys.mjs`、类型、checkJs、渲染、原型与文档/方法检查）；Node v24.22.2。不升 `package.json` 版本、不改 `CHANGELOG.md`、不改 `client/src` 与构建产物。

### 收紧只读守卫的未分类文本与工作流绑定实例校验

背景：结构化 report 任务里的常见写请求因关键词未命中被 ACTION_HINT_RE 直接跳过分类，随后经 structuredTask 放行；工作流节点绑定的实例无法解析或冻结 effectiveBrief 损坏时退化为 legacy-unbound 放行，均绕过只读守卫。

修改点：lib/live/role-guard.js 不再按 ACTION_HINT_RE 跳过未命中文本，改为按分句检查每个片段必须是已分类的只读指令，否则标记 unclassified 进入 needs_review，并移除无分类依据的 structuredTask 放行条件；normalizeBrief 对空说明返回 null，绑定实例说明缺失时转需人工审阅。lib/live/workflow-run.js 对显式绑定但无法解析的 assignedInstanceId 构造 brief:null/bound:true 的依据，避免回落到其他岗位或无绑定放行；真正无岗位绑定的旧工作流仍保留 legacy-unbound。补充标题/正文/描述/提示双向断言及无实例、null/空 effectiveBrief 工作流用例；调整一处既有协同测试任务标题为明确只读指令。

验证：node --test lib/live/role-guard.test.js 20/20；node --test lib/live/*.test.js 2431/2431；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run check:js、node scripts/render-check.mjs、node scripts/check-method.mjs 均通过。

## [1.8.6] — 2026-12-18

### 移除 Agent Token 上限，识别后端额度耗尽

背景：后端用量上报不完整会让已正常退出的任务阻塞后续工作。

修改点：Token 仅用于统计，移除上限、冻结和人工豁免。后端明确报告额度耗尽时标出原因并暂停对应后端自动调用。保留运行次数、并发与退出确认约束。

验证：双模式回归覆盖缺失用量、旧上限、退出确认和迟到用量去重。模拟后端覆盖额度耗尽、普通限流与恢复。

### 独立内核控制入口支持受信配置、持久预算与摘要产物

背景：A0-A 独立控制入口此前只执行无配置的固定任务，缺少可信策略、运行预算和可核对产物，旧 schema 也没有承载这些状态的表。

修改点：SQLite schema 升到 3，新增 `kernel_policy` 与 `kernel_runs` 表，schema 1/2 仍须显式升级，并支持 v2 升级保留原回执；状态目录允许私有 `artifacts/` 目录。`KernelControl` 新增 `configure`（允许任务、`maxRuns`/`maxTokens`、固定 Codex 版本；规范化摘要保存，同内容幂等、不同内容拒绝）、`status` 预算摘要、`artifact` 摘要读取；claim 与回执同事务检查允许任务和预算并写预留行，完成回执结算用量与产物引用；模型预留、未知退出或未上报用量在有限 token 额度下冻结余额；新控制者接管时把旧 ownerEpoch 的遗留预留转 `unknown`；模型探测在版本不匹配时于调用模型前失败。每次完成运行把规范化结果原子写入 `artifacts/<sha256>.json`（目录 0700、文件 0600）并在回执登记，`artifact` 重新校验路径、权限、字节数、摘要与规范 JSON。`scripts/kernel-control.mjs` 增加 `configure`/`artifact` 并让 `status` 返回策略与预算。

验证：Host 2223/2223、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具）；新增配置限定/幂等/冲突、`maxRuns` 与 token 预算、未上报用量冻结、版本不匹配前置拒绝、产物读取与篡改反例、遗留预留接管、schema v2→v3 升级、artifacts 目录权限测试；`node --check index.js`、`build-client --check`、`check-keys`、`types`、`check:js` 与完整 gates 通过。未实现旧 Engine JSON 单写者迁移/回滚、真实业务后端或业务产物，也未重新调用真实模型。

### 旧领域兼容层首片：只读投影、旧 Bot 岗位快照、确定性旧工单动作与旧 HTTP 只读代理

背景：A0-A 已能只读预览并显式迁移旧 Engine JSON 快照，但迁移后的旧目标、工单、旧 Bot 与旧 HTTP 调用没有内核侧兼容入口。快照必须保持不可变证据，兼容事实只能写内核 SQLite，且旧工单派发要能以稳定动作 ID 找回原结果，不能在重启或恢复后重复创建。

修改点：schema 升至 5，新增 `kernel_legacy_roles`（旧 Bot → 不可变 `legacy-bot` 岗位快照）与 `kernel_legacy_actions`（确定性旧工单动作台账）；schema 1/2/3/4 须显式 `upgrade: true`，v4→v5 仅补表并保留既有运行与迁移行。新增 `lib/orchestration/legacy-compat.js`：`readLegacyMigratedState` 要求迁移完成并重算快照/清单摘要（回滚后允许只读）；`legacyStateView` 只读投影旧目标、工单、工作流节点、旧 Bot、旧 `roles.json` 岗位/实例与计数；`mapLegacyBotsToRoleSnapshots` 沿用旧 `importLegacyBots` 映射把旧 Bot 规约为 `R-legacy-<hash10>` 岗位内容快照，幂等、冲突/非法定义拒绝且不创建实例；`legacyTicketIdentity`/`dispatchLegacyTicket` 用稳定动作 ID 与确定性 `tkt_<hash16>`，先查动作台账再查快照中同 ID 或 `workflow.key` 工单（命中直接采用），否则先落 `planned` 再通过注入执行器至多执行一次并结算 `completed`/`unknown`，同动作异输入 409，执行异常/未确认与新控制者接管旧 epoch 计划都保持 `unknown` 不盲重试；`reconcileLegacyActions` 按快照对账并报告未决；`legacyRolesView`/`legacyActionsView` 读取内核侧兼容表。`KernelControl` 与 `scripts/kernel-control.mjs` 新增 `legacyState`/`mapLegacyRoles`/`legacyRoles`/`legacyActions`/`legacyTicket`/`reconcileLegacy` 及 CLI `legacy-state`/`map-legacy-roles`/`legacy-roles`/`legacy-actions`/`legacy-ticket`/`reconcile-legacy`。`legacy.js` 的回滚门槛把兼容岗位快照与动作行计为迁移后事实。新增 `lib/orchestration/legacy-http.js` 并在 `index.js` 接入：独立内核目录的旧 HTTP 只读查询（`engine/status|goals|tickets|ticket/:id|roles|instances|bots`）代理到兼容只读入口，非 GET 写调用 409 `KERNEL_COMPAT_READ_ONLY`，未迁移 409 `KERNEL_LEGACY_NOT_MIGRATED`，并发控制 503 `KERNEL_BUSY`，不启动内嵌 Engine 也不创建旧状态文件。

验证：新增 `lib/live/legacy-compat.test.js` 9 项：未迁移/篡改快照拒绝、只读投影与不写源目录、旧 Bot 岗位映射字段/幂等/冲突/非法定义/不创建实例、确定性 ID 与输入校验、先查后发与幂等/冲突、执行器成功/抛错/未确认、快照确定性 ID 与动作键采用、恢复对账、旧 epoch 接管不重发、回滚门槛与回滚后拒绝写、CLI 端到端、旧 HTTP 代理与插件路由代理（只读 200、写 409、锁冲突 503、未迁移 409）、schema v4→v5 升级。Host 2276/2276、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。兼容层仍为第一片：内核内尚无旧状态机推进与旧执行器派发，旧 HTTP 写调用未代理，旧 `roles.json` 岗位/实例未并入新内核表，真实业务后端/产物与服务重启仍未验。

### 旧工作流 full-verify/final-check 内建执行与更多旧 HTTP 受控写路由

背景：A0-A 兼容层的旧工作流在未注入钩子时把 `full-verify`/`final-check` 停在等待，旧 HTTP 写代理也只覆盖工单创建/验收/忽略/停止与少量目标动作；需要让部署后全范围验证与终检按旧规则真实执行并写入台账证据，并继续把旧面板的本地写操作安全映射到内核兼容操作。

修改点：`lib/orchestration/legacy-program.js` 为 `full-verify`/`final-check` 增加内建执行（仍保留注入钩子覆盖）：`full-verify` 核对实施工单部署身份/批次与定向复验 `deploymentKey`，按仓库 `workflow.fullVerify` 核对程序 AC 覆盖并用 `runCommand`（或 `deps.runCommand`）在仓库内执行命令、传入 `SUPERAGENT_AC_TARGET/ENVIRONMENT/DEPLOYMENT_KEY`，解析 `acResults`、写入 `artifacts/full-*.log` 工件并逐 AC 校验后追加 `verification` 记录；`final-check` 核对 full-verify 部署批次、解析定向复验报告（缺 target/environment/checked 或错版本时重开 `re-verify` 记 `report-invalid`）、合并 findings 并校验人工处理决定原件、核对部署与定向复验之后同版本/同部署批次的新验证证据或例外，最后在当前 target 把 fixed findings 标 `verified` 并完成台账。新增 `lib/orchestration/legacy-records.js` 负责运行副本台账记录的幂等追加、冲突拒绝与 `recordRefs` 维护；运行副本派发 `re-verify` 时写入 `workflow.deploymentKey`，`legacyNodeOutcome` 输出 `deploymentKey`。`legacy-runtime.js`/`legacy-http.js` 扩展受控旧写：新增 `POST engine/ticket/:id/automation` 与 `goal/:id/action` 的 `goal.range`、`goal.notify`、`ac.request-evidence`、`workflow.confirm`、`workflow.decide`、`workflow.retry`、`workflow.resolve-finding`；工作流目标的 `ac.confirm` 改为追加人工 `verification` 记录并返回回执；修订递增、幂等/冲突、活动与等待节点放回按旧规则实现，其余旧写继续 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。

验证：新增 `lib/live/legacy-program.test.js` 2 项（真实 `runCommand` 执行 `workflow.fullVerify`、工件与记录落盘及 converge@2 终检收口；无配置等待、命令失败退出码、定向复验报告缺 target 重置复验节点与缺部署批次重置复验/全检节点）和 `lib/live/legacy-http-write.test.js` 2 项（`goal.range`/`goal.notify`/工单自动化的边界、幂等与持久化；`workflow.confirm`/工作流 `ac.confirm`/`ac.request-evidence`/`workflow.decide`/`workflow.retry`/`workflow.resolve-finding` 与修订递增、幂等、冲突、状态守卫），并扩展插件路由测试；更新 `legacy-compat.test.js`/`legacy-http-write.test.js` 不支持断言。Host 2301/2301、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：旧 HTTP 其余写路由（工单运行/发布/关卡/回答/改派、目标自主推进/规格自举/修正、工作流签收/验证导入/用量豁免/程序槽位核对、实例/协同/设置等）、旧 `roles.json` 岗位/实例并入、带在飞任务交接、真实旧执行器进程、真实业务后端/产物与服务重启。

### 非工作流旧目标轮次推进与旧 HTTP 受控写代理

背景：A0-A 兼容层已能推进旧工作流目标并代理旧 HTTP 只读查询，但迁移后的非工作流旧目标（loop/delivery 轮次）不会前进，旧面板对内核目录的写调用仍一律 409；需要在不探测仓库规格、不启动内嵌 Engine 的前提下继续推进旧目标轮次，并把安全的旧写调用映射到内核兼容操作。

修改点：新增 `lib/orchestration/legacy-goals.js`，由 `advanceLegacyRuntime`/`advance-legacy` 调用：对工作副本 `goals.json` 中无 `workflowRef` 且非 `done`/`queued`/`stopped` 的目标，按本轮（`ticket.round === goal.round`）已结算工单推进 `round`，检查轮次/每轮工单/token 预算硬上限（轮次按已结算最高轮次 + 1，工单按本轮数量，token 从工作副本 `runs` 累计），触发时置 `blocked`+`blockReason` 并只写一次对应活动，上限放宽后自动 `active`+`unblocked`；记录关联工单、验收（`links.acceptance.ok`）与部署活动；人工验收工单只为显式 `ticket.acIds` ∩ `goal.specs.acIds` 标记 AC 通过并维护 `acSources`（不按正文猜 AC）；失败工单按 `findingCategoryOfRun` 区分环境/代码缺陷，代码缺陷才把已通过 AC 降级为 `failed` 并转 `fixing`，同标题正文失败复用 issue 并累计 `occurrences`；按仓库 `acceptance` 识别终点证据与 `uat_deployed_ok`/`all_acs_verified`，维护 `testing`/`waiting-deploy`/`fixing`/`verifying`/`verdict` 与目标 `done`（缺 `doneWhen` 保守不自动收口）；每轮末尾按创建顺序提升无同仓活跃 loop 目标阻挡的 `queued` 目标。`legacy-runtime.js` 新增 `acceptLegacyTicket`/`dismissLegacyTicket`：验收按仓库 `acceptance` 校验（`merged` 需 merged/deployed 或 `verification.merged`，`deployed` 需 deployed）、相同决定重复提交幂等、支持 `intents`；忽略仅允许 `failed/ci-failed/deploy-failed/queued/ready/awaiting-answer` 并写 `dismissed`/`dismissal`/`dismiss` 活动。`legacy-http.js` 与 `index.js`：旧 HTTP 代理新增受控写白名单——`POST engine/ticket` 走 `legacy-ticket` 动作台账（`requestId`/`actionId` 生成 `http-ticket-<requestId>`，否则规范化输入摘要 `http-ticket-<hash16>`，同内容幂等、异内容 409、限制输入字段与 `route.deliverable`、拒绝 `route.backend` 等覆盖），`POST engine/ticket/:id/accept` 与 `POST engine/ticket/:id/dismiss` 写入工作副本并返回旧形状 `{ticket, cleanup}`（幂等 `unchanged`，前置条件/冲突返回 409 `KERNEL_COMPAT_ACCEPT_BLOCKED`/`KERNEL_COMPAT_DISMISS_BLOCKED`/`KERNEL_LEGACY_TICKET_CONFLICT`）；其余非 GET `/engine/*` 统一 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`；插件路由把请求体透传给写代理。

验证：新增 `lib/live/legacy-http-write.test.js` 4 项（确定性建单/幂等/冲突/输入校验/快照不可变、验收与忽略前置条件/幂等/冲突、未迁移/回滚/锁占用/不支持写路由、插件路由写请求透传），`lib/live/legacy-runtime.test.js` 增补 4 项非工作流目标测试（轮次推进/上限阻塞与放宽/重复活动抑制、合并仓验收与显式 AC 完成、失败 issue 去重/代码缺陷降级/工单与预算上限、排队目标提升），更新 `legacy-compat.test.js` 旧写断言。Host 2291/2291、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：程序节点真实执行、旧 HTTP 其余写路由（运行/发布/闸门/目标动作等）、旧 `roles.json` 岗位/实例并入、在飞任务交接、真实业务后端/产物与服务重启。

### 旧 Engine JSON 支持只读预览、显式快照迁移与内嵌兼容入口守卫

背景：A0-A 仍缺旧 Engine JSON 的单写者迁移、兼容入口与回滚。旧状态目录是多个 JSON 台账与目录的集合，迁移必须先确认没有在飞工作与未知预留、生成可核对的一致性快照，并保证迁移失败/回滚不会覆盖新事实或让内嵌 Engine 成为第二个写者。

修改点：schema 升至 4，新增 `kernel_migrations` 表记录迁移身份（快照摘要、清单摘要、源目录、条目数/字节数、完成/回滚状态与原因）；schema 1/2/3 须显式 `upgrade: true`，v3→v4 仅补表并保留既有运行；状态目录允许私有 `legacy/` 目录并按 `artifacts/` 同样校验。新增 `lib/orchestration/legacy.js`：`previewLegacyState` 只读遍历已知旧材料并计算排序清单与 SHA-256 快照摘要，输出版本/计数/来源水位/受影响仓库与群/旧 Bot 身份/排除项/告警，并把在飞工单、打开实例 Run、协调唤醒、`reserved`/`unknown` 预留、阻塞台账、未知或摘要不符模板、缺失依赖、损坏 JSON、未识别条目与符号链接列为阻塞；`migrateLegacyState` 在空闲独立目标持锁复制快照到 `legacy/state/`、写 `legacy/manifest.json` 并逐文件复核后记录迁移行（同快照幂等，异快照/目标繁忙/路径重叠拒绝，失败保留快照与 `legacy/failure.json`）；`verifyLegacyMigration` 重算清单与文件摘要并拒绝篡改；`rollbackLegacyMigration` 仅在无迁移后配置/运行/事件/回执时标记 `rolled_back` 并保留快照，之后该目录拒绝新运行/配置与再次迁移。`KernelControl`/`scripts/kernel-control.mjs` 新增 `migrateLegacy`/`verifyMigration`/`rollbackMigration`/`migration` 与 CLI `preview-legacy`/`migrate-legacy`/`verify-migration`/`rollback-migration`、`status.migration`。兼容入口：`kernelStatePresent` 识别含 `kernel.sqlite`/`kernel-owner.sqlite` 的目录，内嵌 `Engine.load()` 在任何读写前抛 `KERNEL_INDEPENDENT_MODE`，插件入口对未就绪状态返回带原因 503 且不启动第二写者；`openKernelStore` 继续拒绝旧 Engine 材料目录。

验证：新增 `lib/live/legacy-migration.test.js` 25 项：只读预览计数/摘要/不改源目录、各阻塞注入（在飞工单与 Run、预留/唤醒、未知与摘要不符模板、缺失依赖、阻塞台账、损坏记录、未知条目、符号链接、不安全源目录）、显式迁移与幂等重放、篡改与不匹配、目标繁忙/冲突/源目标重叠、回滚门槛与幂等、回滚后拒绝新运行/配置、CLI 端到端、schema v3→v4 升级、内嵌 Engine 与插件入口拒绝内核目录。Host 2267/2267、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。迁移只冻结快照与迁移身份，旧领域兼容执行层、带在飞任务交接、真实业务后端/产物与真实服务重启未做。

### 程序节点真实执行与其余受控旧 HTTP 写路由

背景：A0-A 兼容层的旧工作流状态机此前把所有程序节点一律停在 `waiting-external`，旧 HTTP 代理也只允许建单/验收/忽略，其余旧写调用一律 409；需要在不伪造通过、不启动内嵌 Engine 的前提下让程序节点按工作副本记录、契约与证据工件真实推进，并把安全的停止与目标动作映射到内核兼容操作。

修改点：新增 `lib/orchestration/legacy-program.js`，由 `advanceLegacyRuntime`/`advance-legacy` 通过 `programDeps` 调用：`gates` 核对实施节点成功与冻结候选；`validate-acs`/`verify-acs` 读取工作副本 `workflow/<goalId>/records/*.json`（校验文件名/JSON/`recordRefs`）用纯 `evaluateAcs` 对照契约求值并核验 `artifacts/` 证据文件存在/非空/声明摘要；`merge-findings` 解析测试报告 JSON、校验 target/environment 并合并台账，不合格报告把测试节点退回 `pending`（`report-invalid`），按路线区分业务/环境/代码缺陷；`deliver` 对已交付状态直接成功，`workflow-held` 调注入 `deps.publish`（返回状态对象或工单补丁），未注入等待，抛错记环境失败 `publish-failed` 停车且不重试远端副作用；`pr-ready` 对 `merged`/`deployed` 直接终点成功或调 `deps.prReady`；`await-deploy` 按仓库 `acceptance` 与部署记录身份（state/deployJob/commit/matchesHead/契约 target/environment）判定并把开放代码缺陷 finding 标 `fixed`；`full-verify`/`final-check` 通过 `deps.fullVerify`/`deps.finalCheck` 钩子执行，未注入保持等待；`advance-goal` 的 `paused` 检查提前到所有节点类型之前。`legacy-runtime.js` 新增 `stopLegacyTicket`（排队转 `ready`+`stop`，运行中写 `stopRequested`，等回答/终态 409 `KERNEL_COMPAT_STOP_BLOCKED`，重复幂等）与 `legacyGoalAction` 白名单：`goal.stop`（停止目标并停同目标排队/在飞工单）、`goal.resume`（同仓活跃 loop 阻挡时排到其后 `queued`）、`goal.close`（置 `done`、清 `stopped`、幂等）、`goal.cancel`（仅 `queued`）、`ac.confirm`（仅非工作流目标：校验 AC 属于 `goal.specs.acIds`、写 `acResults`/`acSources`/`acEvidence` 与活动并重算 `all_acs_verified`；工作流目标 409）。`legacy-goals.js` 新增 `recomputeLegacyGoalConditions`；`legacy-http.js` 新增 `POST engine/ticket/:id/stop` 与 `POST engine/goal/:id/action` 受控写路由，其余旧写继续 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`；`service.js` 透传 `programDeps`。

验证：新增 `lib/live/legacy-program.test.js` 4 项（gates/validate-acs 通过/失败/过期等待与证据工件核对、merge-findings 合并与不合格报告退回、await-deploy 部署身份匹配/不一致与 findings 标记 fixed、deliver/pr-ready 本地状态/注入钩子/发布失败停车/合并仓本地终点、final-check 钩子与 converge 完成），`lib/live/legacy-http-write.test.js` 新增 2 项（工单停止按状态与幂等；目标 stop/resume/close/cancel/ac.confirm 白名单、排队恢复、错误与工作流目标拒绝）并扩展插件路由测试；更新 `lib/live/legacy-runtime.test.js` 与 `lib/live/legacy-compat.test.js`。Host 2297/2297、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：`full-verify`/`final-check` 内建命令执行、旧 HTTP 其余写路由（运行/发布/闸门/目标范围/工作流决定、实例/协同/设置等）、旧 `roles.json` 岗位/实例并入、带在飞任务交接、真实业务后端/产物与服务重启。

### 内核内旧领域运行副本、旧工作流状态机推进与旧执行器派发/结果回写

背景：A0-A 兼容层此前只做只读投影、旧 Bot 岗位快照和确定性旧工单的先查后登记，没有内核侧工作副本或内建旧执行器；迁移后的旧工作流目标停在原状态，旧工单也无法在内核里继续推进。快照仍须保持不可变证据，旧状态文件只能由内核兼容层写入，派发必须保持稳定动作 ID/确定性工单 ID 与崩溃恢复语义。

修改点：新增 `lib/orchestration/legacy-runtime.js`。首次会写旧领域的兼容操作把验证过的快照一次性装配为私有运行副本 `legacy/runtime/state/`（0700/0600，`legacy/runtime/runtime.json` 记录来源快照摘要与迁移 ID，快照 `legacy/state/` 保持不变并继续通过 `verify-migration`）；`legacy-compat.js` 的 `readLegacyMigratedState`/`legacyStateView` 在副本存在时投影副本（`source: 'runtime'`，否则 `snapshot`），`store.js` 打开时校验 `legacy/runtime` 与 `legacy/runtime/state` 私有目录，`legacy.js` 回滚门槛把运行副本计为迁移后事实。默认旧工单执行器 `executeLegacyTicket` 把 `legacy-ticket` 的确定性工单写入工作副本 `live-state.json`（旧字段形状、`queued`、`routeSelection`、`origin`/`activity`、`ticketOrder`），同动作/同工单先查后采用；`KernelControl.legacyTicket` 默认使用它，`{ execute: null }` 保留纯计划，`reconcile-legacy` 同步在工作副本中按确定性 ID 或 `workflow.key` 找回崩溃遗留。`advanceLegacyRuntime`（CLI `advance-legacy`）按旧纯函数 `nextActionOf`/`nodeInputDigestOf` 推进旧工作流目标：`legacyNodeOutcome` 对账 `dispatching`/`running` 节点（报告需 `links.report.text`，变更需 `workflowHold.candidate.commit`，否则失败停车并置台账 `waiting`），就绪 Bot 节点以 `actionKeyOf` 动作键与确定性 `tkt_<hash16>` 派发（复用已存在 ticket、写 `intention`/`attemptIds`/`inputDigest`、递增 `budget.tickets`），遵守 `budget.limits.tickets/iterations` 与旧 `live.json` 的 `paused`/`pausedDispatch`，人工节点转 `waiting-human`、程序节点转 `waiting-external`（不伪造通过），全部成功按旧终点规则写台账 `completed`+`endpoint` 并标记目标 `done`/`verdict`/`endpoint`；服务层 `advanceLegacy({ execute })` 支持注入旧执行器回调在同一次调用内连续对账推进（受 `maxPasses` 上限）。`settleLegacyTicket`（CLI `legacy-settle TICKET_ID outcome.json`）校验并回写旧执行器结果 `status`/`report`/`candidate`/`runId`/`error`：未知工单 404、终态同结果幂等、异结果 409、非法输入 400。`scripts/kernel-control.mjs` 增加 `advance-legacy`/`legacy-settle`。

验证：新增 `lib/live/legacy-runtime.test.js` 7 项：运行副本一次性装配/私有权限/标记/快照不可变/回滚阻止/不安全副本目录拒绝、确定性旧工单默认派发与幂等、运行时工单恢复对账、无执行器单步派发与幂等、结算校验/幂等/终态冲突、报告与变更产物判定及失败停车、暂停开关与注入执行器单次推进、台账与目标完成、CLI 端到端（`legacy-ticket`/`advance-legacy`/`legacy-settle`/`legacy-state`）；更新 `lib/live/legacy-compat.test.js` 覆盖默认执行器与纯计划模式。Host 2283/2283、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：非工作流旧目标轮次/收敛状态机、程序节点真实执行、旧 HTTP 写调用受控代理、旧 `roles.json` 岗位/实例并入新内核表、在飞任务交接、长期服务与真实业务后端/产物、真实服务重启与未确认退出实测。

### 独立本机控制命令支持固定检查、模型中断与跨进程恢复

背景：独立 SQLite 存储缺少可运行的本机控制入口。

修改点：新增 scripts/kernel-control.mjs，对专用目录执行 init、status、run、show、resume。允许本包语法检查、Codex 版本探测和固定只读算术题，先预留后运行，结果未知不自动重试。

验证：控制入口专项 6/6 通过，隔离目录执行两种固定任务并跨进程回读。另用真实 Codex 中断后新 Run 重做，同一请求重复恢复不再启动。未接管生产引擎。

### 工作流外部程序节点纳入统一并发池且不占模型预算

背景：P0 停止与执行许可要求独立派发的程序活动也计入并发边界。工作流 `deliver/pr-ready/await-deploy/full-verify` 节点会执行发布、远端查询/合并或全范围验证命令，此前不占 Host 并发池，可能与协同/成员/工作流 Agent 运行同时超限。

修改点：`lib/live/workflow-store.js` 新增 `reserveProgramSlot`/`settleProgramSlot`，以 `kind:'program'` 预留占池槽位，不计 `agentRuns`、不占 token 余额、不进入用量豁免列表；显式重试可重新武装 consumed/released 槽位，未知槽位拒绝自动重放；接管工作流目录时遗留程序预留转 `unknown` 并继续占池。`lib/live/workflow-run.js` 仅让执行外部/命令活动的程序节点在统一池锁内准入，池满时停在 pending 并保留 `workflow.pool-full` 原因，成功/等待后结算槽位，异常保留 unknown 并在后续 tick 以 `workflow.program-reconcile` 停下等待核对；纯台账/缓存投影不占池。补中英文原因词条并重建客户端产物。

验证：新增程序槽位预算隔离/接管转 unknown/占池反例、池满时交付程序节点不发布且释放后成功反例、遗留 unknown 程序槽位阻止自动重放反例，修复前失败、修复后通过。Host 2236/2236、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；未做真实强杀、跨进程接管联调或浏览器实测。

### 未知程序槽位提供人工核对入口并补真实强杀反例

背景：P0 停止与执行许可要求未知程序槽位可人工核对。工作流 `deliver/pr-ready/await-deploy/full-verify` 程序节点预留 `kind:'program'` 槽位后，若进程中断，接管会把遗留预留转为 `unknown` 并继续占用并发池、以 `workflow.program-reconcile` 阻止自动重放；此前没有让操作者查看外部事实后解除占用的入口，节点会一直停在等待。

修改点：`lib/live/workflow-store.js` 新增 `reconcileProgramSlot`，仅允许核对 `unknown` 状态的程序槽位：按 `consumed`（确认外部动作已发生）或 `released`（确认未发生、可安全重放）结算，写入 `programReconciliation`（决定引用、结论、操作者、时间、原因），同一决定引用幂等、另一决定拒绝，`reserved` 槽位须正常结算，过期快照拒绝；停在 `workflow.program-reconcile` 的节点回到 `pending` 并清除错误、台账 `waiting` 回到 `active`；槽位重新武装时清除上一轮核对标记。`lib/live/goals.js` 新增 `reconcileWorkflowProgramSlot`（`slotId`/`outcome`/`reason`/`requestId` 校验、不可变决定记录 `program-slot-reconcile` 与原件索引、请求幂等/冲突、目标与台账状态守卫、槽位快照变化检测），`lib/live/engine.js` 新增 `workflow.reconcile-program` 动作并注入服务端操作者。`client/src/cockpit.js` 在验证台账列出未知程序槽位并提供「核对程序槽位」确认弹窗（结论选择、必填依据、取消不发请求、失败保留输入与 requestId 重试、回执展示），`client/src/i18n.js` 与中英文案同步并重建客户端产物。

验证：新增台账层核对语义/幂等/快照/放回节点单测、真实子进程 SIGKILL 强杀预留程序槽位后接管转 `unknown` 占池并可核对的回归、程序节点核对后重新武装并成功交付的 workflow-run 回归、`workflow.reconcile-program` 动作的输入校验/服务端操作者/幂等冲突/状态守卫/决定原件回读回归、API 路由 4xx 双语 code 回归，以及 jsdom 渲染 12 项核对区块/对话框/双语/回执断言。Host 2240/2240、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。未做真实 Host 停止/重启组合、长期服务或真实外部平台副作用唯一性验证。

### 协同结论校验必需产物与父节点交接材料，工作流父节点等待验收后接力

背景：协同结论只检查任务收尾、未决问题和取消说明，不检查任务必需产物是否交付；调查节点绑定的成员工单完成后工作流父节点可直接推进，未经结论包验收。

修改点：结论包新增 `deliverables`（任务 ID 可选、产物名与证据引用必填，证据引用须在 `evidenceRefs` 中）及 `problems/options/acIds/risks/steps` 字段；提交与接受都校验 succeeded 任务的必需产物，取消/作废任务以取消说明代替，父节点绑定调查/设计时还须具备对应交接字段；协调者输出解析与面板结论表单同步支持这些字段。协同可声明 `parent: { nodeId, taskRole }`；工作流对绑定父节点的节点增加交接门禁：结论验收前停在 `waiting-external`，验收后输出 `collaborationHandoff` 与摘要工件并继续后继节点；等待审计事件不再把已成功的计划任务降级为等待。

验证：Host 2225/2225、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具）；新增缺失必需产物、错误证据引用、未解决冲突、父节点字段缺失、直接交付被拒与正常接力测试；完整 gates 通过。未做真实多成员协同、真实子协同或浏览器实测。

### 协同结论按当前计划验收，未决冲突和缺少取消说明时阻止关闭

背景：结论提交仅检查任务状态，接受时未核对计划换版与迟到冲突。

修改点：提交结论须带当前 planId，旧客户端请刷新。提交与接受在协同台账事务内检查任务、问题、冲突和取消说明，拒绝过期结论。自动收口保留等待，普通备注仍可交接。未补齐取消说明时阻止计划后继派单，补齐后传递给后继工单。成员页面支持录入和回读取消理由及影响，结论表单提交设计选择、影响、验证和后继任务。

必需任务取消须在 goal-access.json 的 requiredTaskCancellers 中按目标显式授权。硬节点不可豁免，计划换版重新核对。

验证：HTTP 与存储回归覆盖越权、撤权、硬节点和在飞任务。存储层 3 条 AC-020 新增回归先失败后通过，后继提前就绪的反例也先失败后通过。另有目标联动自动验收与 HTTP 路由反例。真实多成员验收待做。

### 修复退出未确认 Run 仍判定节点成功并推进后继的问题

背景：代码审查复现 P0 问题：工单已关闭且报告完整，但 Run 的 `exitConfirmed=false` 时，预算虽标记为 `unknown`，内嵌与旧兼容工作流仍把当前节点判为 `succeeded`，后继节点继续推进，存在把未确认退出当作完成证据并重复推进的风险。

修改点：`lib/live/workflow-store.js` 新增共享 `runExitUnconfirmed`（同时识别顶层/worker 的 `exitConfirmed === false` 与 interrupted/unknown/lost 运行状态）并用于 `settlementOutcomeOfTicket`；`settleAttemptInState` 支持在可信迟到确认（明确 `consumed`）时把 `unknown` 预留安全转为 `consumed`，已计入的用量不重复收费、首次拿到用量时只补计一次，并保留 `reconciledFrom: 'unknown'` 审计。`lib/live/workflow-run.js` 的 `nodeOutcomeOf` 在工单成功/失败判定前拦截退出未确认的运行（保留闸门等待优先级），返回可恢复等待：节点停 `waiting-external`（`run-interrupted`），后继不推进，step 1.1 继续重读直到可信确认到达。`lib/orchestration/legacy-runtime.js` 的 `legacyNodeOutcome` 接收并校验 Run，推进循环重读停在 `waiting-external` 的 `run-interrupted` 节点，退出未确认时节点不发散、后继不推进、不自动重放新尝试，迟到确认后恢复节点成功与预算单次结算。`lib/live/shared-constraints.test.js` 新增两项双模式回归，覆盖正常完成、退出未知阻塞/预算占用/重复幂等、迟到确认恢复后继及重启恢复。

验证：先补反例确认修复前失败（退出未确认时节点被判定 `succeeded`），修复后 `lib/live/shared-constraints.test.js` 11/11 通过；Host 2313/2313、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。均为本地夹具/独立目录自动化，不是真实业务验收。剩余风险：尚无操作者显式核对未确认 worker 退出并把 `unknown` 预留人工结算/释放的入口，目前恢复依赖可信迟到 Run 确认；真实服务重启/未确认退出组合、真实旧执行器进程与真实业务 UAT 未验。

### 收紧父节点交接角色与证据归属，台账读取失败阻止推进

背景：已复现三个 P0 漏洞：协同请求可通过 `parent.taskRole` 覆盖工作流父节点角色以绕过交接字段校验；协同台账读取异常时 `collab-handoff` 默认放行父节点推进；结论交付条目可省略 `taskId` 用同名产物跨任务满足要求，证据仅自报在 `evidenceRefs` 中而不核验真实性与归属。

修改点：`collab-handoff.js` 以工作流节点权威 `taskRole` 为准，请求角色不一致或缺失直接阻断，台账 `listViews` 异常或 `readProblem` 返回 `workflow.collab-handoff-unreadable`；引擎创建协同父节点绑定须指向该目标工作流节点并拒绝未知节点或角色不一致。`coordination.js` 要求 `deliverables` 必带 `taskId` 且只能匹配该任务的必需产物，同名产物不可跨任务复用；证据须为任务自有 `ticket:<ticketId>` 或任务名下实际存在、非空、无路径越界的 `artifact:*` 原件，提交与接受均核验，禁止同一证据跨任务复用，执行器结算把工单与产物引用写入任务证据；同步更新协调者解析/提示词、面板结论表单和错误词条。

验证：新增父节点角色覆盖、台账读取异常、缺失 taskId、跨任务同名/复用证据、伪造/越权/缺失原件失败反例并修复；Host 2229/2229、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具）；完整 gates 通过。未做真实多成员/真实子协同或浏览器实测。

### 迟到执行与协调者结果不覆盖新计划或停止后的协同

背景：P0 停止与执行许可仍缺迟到结果反例。执行器结算只按任务 ID 更新，未携带工单原计划版本，旧计划在飞结果可能覆盖新计划同名任务状态或证据；协调者模型在停止/暂停、目标停止、协同关闭或计划换版后才返回时，仍会提交计划/结论或向已关闭协同写结果。

修改点：`lib/live/executor.js` 结算成员任务时携带 `ticket.collaboration.planId`，由 `CoordinationStore.updateTask` 校验当前计划，过期计划结果被拒并保留新任务状态。`lib/live/engine.js` 在协调者 worker 返回后重读协同、目标与当前计划版本：停止/暂停/目标停止/关闭/换版时不再应用计划或结论，原始结果归档为备注（关闭时仅保留运行记录），结束唤醒并返回 `coordinatorRun.action='late'`（含 `lateReason`）；正常路径以及归档写入失败不使协调者运行崩溃。`client/src/coordination.js` 补「迟到结果已归档（未应用）」动作文案并重建客户端产物。

验证：新增旧计划更新陈旧反例、旧计划执行器结算 planId 断言、停止后迟到结论归档反例与换版后迟到结论归档反例，修复前失败、修复后通过。Host 2236/2236、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；未做真实进程强杀、长期服务或浏览器实测。

### 收紧普通只读自动采用边界，拦截扩大范围与伪装只读调整

背景：AC-005 剩余条件要求补范围扩大与伪装只读调整的组合验收。`_classifyCoordinationPlan` 此前只比较标题/说明、岗位与状态，把改写既有只读任务说明、给既有只读任务新增必需产物/必需标记/工作流绑定/岗位版本、移除既有依赖、删除必需任务，以及新增带必需标记或 `nodeId`/`taskRole` 的只读任务都当作普通只读调整；打开 `autoAdopt: ['ordinary']` 时会自动采用。`checkRequiredRevision` 的必需任务/产物移除保护也没有测试。

修改点：`lib/live/engine.js` 的 `_classifyCoordinationPlan` 把上述改变验收条件、工作流绑定、必需标记、岗位版本、既有依赖或任务说明的修订归为 `protected`（等待人工），删除必需任务同样受保护；内容不变的只读任务增减、同态只读任务调整与补充等待关系仍为 `ordinary`。`checkRequiredRevision` 继续在采纳前拒绝移除必需任务、节点/角色绑定或必需产物。

验证：新增 AC-005 组合验收测试（删除必需任务受保护且采纳被 `coordination.required-removal` 拒绝；新增写任务、只读岗位必需/绑定任务、改写既有只读说明、既有只读任务新增必需产物/必需标记/工作流绑定/岗位版本、移除既有依赖均不自动采用；纯只读新增与补充等待关系仍自动采用）与 `checkRequiredRevision` 直接反例。Host 2242/2242、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。未做自然语言任务说明的语义裁决。

### 协同与工作流共用并发池，重启核对占用并按无进展停车

背景：协同运行与工作流节点各自按台账预留，一个目标内并发没有统一上限；Host 重启后协同预留保持 reserved 会永久冻结预算；连续无新结果的协调者/成员运行不会停车。

修改点：新增 `lib/live/concurrency.js`，按系统 `executor.maxConcurrent`（默认 2）与协同 `budget.maxConcurrent` 取更严上限统计协同与工作流预留，配对尝试只计一次，unknown 继续占用；执行器准入、工作流节点派发、协同自动派发与自动唤醒统一先检查并发池。`CoordinationStore.reconcileReservedRuns` 在引擎加载时把遗留 reserved 记为 unknown 并保留用量占用，`WorkflowStore.claim` 同步把中断的 `collaboration:` 尝试记为 unknown。协调者与成员运行结束后记录连续无进展窗口，连续 3 次（可由 `budget.maxNoProgress` 配置）没有采纳计划、任务成功或阻断问题/冲突解决时暂停协同；操作者显式恢复会重置连续计数。协同详情返回 `budget.maxConcurrent`、`budget.maxNoProgress` 与 `noProgress` 状态。

验证：Host 2217/2217、发布工具 12/12、渲染 780 项通过（另跳过 1 项 UAT 归属夹具）；新增并发池去重/更严上限、真实协同运行竞争、工作流节点等待并发槽、跨台账重启核对、无进展停车与各类进展重置测试；`node --check index.js`、`build-client --check`、`check-keys`、`types`、`check:js` 与完整 gates 通过。未做真实进程强杀、真实并发停止/重启组合或浏览器实测；独立派发的程序任务尚未纳入同一池。

### 修复并发兼容推进重复发布、Run 归属校验与工单失败预留不结算

背景：代码审查复现三个问题：并发调用旧工作流兼容 `advanceLegacy` 会重复发布同一外部动作，且执行前未持久化预留/重启可能重放；兼容预算结算读取 Run 用量时未校验目标、工单、节点与运行身份，可能跨工单归属或重复计量；工单明确失败后尝试预留仍停在 `reserved`，成功、失败、未启动与退出未知缺少统一结算规则。

修改点：`lib/live/workflow-store.js` 新增内嵌与兼容共用的业务约束 `runUsageTokensOf`、`runOwnershipProblem`、`ticketConfirmedNotStarted`、`settlementOutcomeOfTicket` 与 `bindAttemptInState`；`reserveAttemptInState`/`settleAttemptInState` 持久化并校验 goalId/nodeId/ticketId/runId 绑定，结算只对归属当前预留的 Run 计量一次（修复轮独立预留可共用同一 Run），`released` 重新武装重置运行绑定，跨工单/目标/节点引用返回 `owner-mismatch`/`duplicate-run`。`lib/live/workflow-run.js` 为每个台账串行化 `advanceWorkflow`，派单时绑定尝试工单并在结算时解析归属 Run（含校验操作台账 `ticketId`）；成功、失败、确认未启动、退出未知与交接等待统一按共享规则结算，归属不符时保留节点停车等待核对且不采纳外部用量。`lib/live/executor.js` 在工作流尝试（含修复轮）预留与结算携带目标/工单/节点/Run 身份。`lib/orchestration/legacy-runtime.js` 为运行副本的全部写入口加入可重入互斥队列；程序节点调用外部钩子前先持久化节点 `running`、意图与程序槽位预留，重启恢复把遗留 `reserved` 程序槽位转 `unknown` 并停在 `workflow.program-reconcile`，不自动重放；Bot 派发/结算复用共享身份与结算约束，旧执行器异常记 `unknown` 并停车待核对，退出未知/未启动/成功/失败统一结算并在台账记录 `run-owner-mismatch`、`legacy-executor-unconfirmed` 状态，忽略工单记录 `fromStatus` 以识别排队期未启动。`lib/live/shared-constraints.test.js` 补齐双模式并发、Run 归属/重复计量、四类结算规则与异常/重启/幂等反例。

验证：先补失败反例确认修复前失败（内嵌并发发布 2 次、预留缺少 `runId` 绑定、内嵌与兼容显式失败后预留仍为 `reserved`），修复后 `lib/live/shared-constraints.test.js` 9/9 通过；Host 2311/2311、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。均为本地夹具与独立目录自动化，不代表真实业务验收或真实服务重启/UAT。仍未完成：旧兼容 HTTP/动作白名单尚未开放程序槽位人工核对入口，旧执行器真实进程用量上报、真实服务重启与未确认退出组合、真实业务产物与业务 UAT 待验。

### 修复目标读权限、兼容工作流预算/父节点交接与程序槽位重复预留

背景：已复现四个越权/绕过问题：独立内核迁移后未加载迁移快照/运行副本中的目标读权限，未授权 Peer 仍可读取目标；旧工作流兼容执行自行实现预算检查而漏掉 `agentRuns`/`tokens` 限制，额度为零仍可启动执行；兼容路径在节点完成时未复用父节点协同交接门禁，子协同未验收时父节点仍可成功；程序槽位被人工核对为 `consumed`（确认外部动作已发生）后，同一动作键仍可重新预留，存在重复执行风险。

修改点：`lib/live/goal-access.js` 统一解析内嵌根目录与独立内核迁移快照/运行副本中的 `goal-access.json`，并在独立模式下从 `legacy/runtime/state` 或 `legacy/state` 的旧工单/Run 解析目标归属，缺策略保留原认证边界、坏策略失败关闭；`canCancelRequiredTask` 复用同一策略解析。`lib/live/workflow-store.js` 抽出内嵌与兼容路径共用的纯约束 `planIntentionInState`、`reserveAttemptInState`、`settleAttemptInState`、`reserveProgramSlotInState`、`settleProgramSlotInState`：`reserveProgramSlotInState` 对已由人工核对为 `consumed` 的槽位拒绝重新武装（`released` 可按规则重新武装），`workflow-run.js` 将拒绝映射为 `workflow.program-consumed` 并停回节点，重读循环跳过被阻止的程序节点；`legacy-runtime.js` 的 Bot 派发改用共享意图/尝试预留与结算（含未上报用量保守冻结），程序节点改用共享程序槽位预留/结算，并新增 `workflow.program-consumed` 中英文案（重建客户端）。`legacy-runtime.js` 复用 `collaborationHandoffForNode` 与运行副本 `CoordinationStore`：父节点工单完成后须等绑定协同验收并输出交接包，协同台账不可读时阻断，支持停留在等待后重试恢复。新增 `lib/live/shared-constraints.test.js` 以同一场景驱动内嵌与独立两种模式（正常、异常/拒绝、重启/重开、幂等），并补旧 HTTP 插件路由的授权/撤权/重启回归。

验证：新增 `lib/live/shared-constraints.test.js` 5 项（目标读权限、预算零额度与未上报用量、正常预算计数/重开幂等、父节点交接等待/验收/损坏/重启、程序槽位 consumed 核对拒绝/正常路径/重启），`lib/live/legacy-http-write.test.js` 增 1 项（迁移目录插件路由未授权 Peer、撤权、坏策略与重启），更新 `lib/live/workflow-store.test.js` 与旧兼容测试夹具记录上报用量。Host 2307/2307、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过。仍未完成：独立内核授权变更入口与真实服务重启、真实业务后端/产物与业务验收；旧 HTTP 其余写路由仍待接。

### 协同唤醒和成员执行前复核暂停、目标状态和额度

背景：排队目标可唤醒协调者，协同台账读取失败时执行器仍可能放行，额度耗尽会挡住已执行任务的状态回写。

修改点：启动、派单和成员执行前检查当前许可。限制为零也阻止新启动。成员执行器计入同一轮内的返工次数和 token，未启动不扣协同次数，允许终态回写。协同及目标台账分别在启动前预留，有限 token 余额由一次调用独占到结算。

验证：新增 2 条协同联动反例并扩展执行器回归。协调者、成员及返工竞争最后一个名额、有限余额互斥、重载、未启动释放和未知冻结有自动化覆盖。跨台账故障核对仍待验。

### 同步目标待办原因码与 Token 统计规则

背景：取消 Token 上限后，目标契约仍列出已停用的 budget-limit，导致分支和 PR 的状态检查失败。

修改点：移除过期原因码，修正总数及对应常量名称，区分退出未知与后端额度耗尽。

验证：check:states 核对目标契约与代码中的 12 种原因码，均一致。

## [1.8.5] — 2026-12-18

### 新建目标按描述自动匹配仓库规格，未命中按交付型处理

背景：群里发「目标：<一句话>」不带 UC/AC 编号时，`goalDraft` 会把空 scope 当成整张 AC 表，确认卡列出全部 AC 并报整表人工 AC 数（G-000050 在 ml-ebs 列出了 433 条 AC、159 条人工 AC）。要求人自己翻规格找 UC 也不现实：仓库里常有大量既有 UC，而目标描述未必知道对应的 UC 编号。

修改点：
- 新增 `lib/live/spec-match.js`：纯函数确定性词法匹配。目标与仓库 UC id/标题分别切成 ASCII 词与中文二元组，去掉通用开发词，按语料 IDF 加权；最高分候选需覆盖目标词至少 35% 或命中 3 个词才成立，分数接近（>=65%）且命中 2 词以上的候选一并给出。无模型调用，同输入同结果。
- `lib/live/goals.js` 新增 `updateDraft`：把引擎确定的 scope/mode/scopeMatch 写回 pending 草案，「开」沿用同一范围。
- `lib/live/engine.js` `goalDraft`：仓库有 AC 表而目标未写范围时自动匹配——命中则把对应 UC 写入草案 scope（`scopeMatch.hit='spec'`）；未命中则草案转为交付型（`scopeMatch.hit='delivery'`），不再抛 400、不再把整张 AC 表冻进目标。显式写 UC/AC 或面板选交付型的行为不变。
- 群确认卡与面板确认卡展示匹配结果与命中说明（`规格匹配：按目标描述选出 …` / `未找到相关 UC，按交付型处理`）；群卡的范围行按 UC 范围列出该 UC 的 AC，不再拿整表前三条充数；面板范围提示改为「可以留空，自动匹配；匹配不到按交付型」。
- 仍可显式写「交付目标：<一句话>」或面板选交付型并留空，直接交付；无规格仓库仍留空自举。

验证：`node --test lib/live/spec-match.test.js` 2/2；Host `lib/live/engine-goals.test.js` 82/82；完整门禁见交付说明。

### 工作流目标在确认被测版本前不再把人工 AC 列为待确认待办

背景：已确认契约但未绑定候选的工作流目标会把范围内全部未决人工 AC 当成 `needsHumanKind: ac-confirm`，在「需要你」工作台铺出上百条「审阅 AC」待办并提示去验收证据点击通过/不通过；但验收证据的按钮在候选未确认时是禁用的，后端 `ac.confirm` 也会 409 拒绝（`goals.workflow-target-unconfirmed-ac-record`），把人引到点不了的位置。

修改点：`lib/live/goals.js` 的 `project()` 对工作流目标只在 `contract.confirmedAt` 与 `contract.target` 都已确认、且无 `specDrift`/`readProblem` 时才把未决人工 AC 报为 `ac-confirm`；绑定候选前不再生成 `attention` 条目或 `ac.confirm` 动作。旧目标（无 `workflowRef`）行为不变；`docs/reference/goal-contract.md` 同步说明。

验证：`node --test lib/live/goals.test.js` 148/148；`node --test lib/live/goals-attention.test.js` 通过；`node --test lib/live/*.test.js` 2183/2183。

### 确认候选版本前显示冻结候选并预填完整提交

背景：工作流目标把被测版本绑到实施冻结的候选提交上，但「确认候选版本」弹窗只有一个空白输入框，目标投影也不带候选信息；用户只能去工单抽屉找 10 位短码，而后续复核/交付按完整 SHA 全等匹配，短码或候选 id 会静默对不上。

修改点：`lib/live/goals.js` 的工作流投影新增 `candidate`（implement 节点的 `outputs.candidate` 优先，节点停在等待外部时回退到关联工单的 `workflowHold.candidate`），只暴露 id、完整 commit、tree/digest/baseSha 与来源节点/工单；`client/src/cockpit.js` 在验证台账候选字段旁展示「冻结候选 id · 完整提交 · 来自工单」，未绑定或与当前 target 不同时可见，「确认候选版本」弹窗打开时预填该完整提交并说明可改；新增中英文词条；`docs/pages.md` 同步。

验证：`node --test lib/live/goals.test.js` 148/148；`node --test lib/live/*.test.js` 2183/2183；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 775/775（另 1 项既有跳过，含冻结候选展示、弹窗预填与提交完整 SHA 断言）；`node scripts/check-keys.mjs` 通过（2041 literal / 1260 shared / 2984 page-local / 697 Host reason codes）；`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-method.mjs` 通过；`node scripts/gates.mjs` 15/15（291.1 秒）。

### 环境失败停在 waiting-external 的实施节点在工单恢复跑完后自动推进

背景：预算等环境失败把工作流节点停在 `waiting-external` 后，操作者恢复同一张工单并跑完（冻结候选、闸门通过、工单 workflow-held），控制器却只重读 `dispatching/running` 节点或 `run-interrupted` 等待节点，实施节点永远停在旧错误上，复核与候选绑定都不派发。

修改点：`lib/live/workflow-run.js` 的推进器把 `waiting-external` 的 bot 节点（保留 `run-interrupted` 原有路径，排除 `pendingAssign` 与 program 节点）在关联工单离开在飞状态、结果已不是等待时重新求值；非 `run-interrupted` 的等待节点只采纳成功结果，避免失败结果每 tick 重放。同工单恢复不重开新尝试，原工单/run 继续留作审计。

验证：`node --test lib/live/workflow-run.test.js` 101/101；`node --test lib/live/*.test.js` 2183/2183；`node --test scripts/release.test.mjs` 12/12。

## [1.8.4] — 2026-12-17

### 完成条件证据链接只滚动目标抽屉，不再顶起整个 DSH 面板

背景：点击完成条件卡片里的契约/AC 证据链接时，`GoalSheet` 的 `openAc` 用 `row.scrollIntoView({ block: 'center' })`
定位到「逐 AC 验证台账」行。`scrollIntoView` 会滚动所有可滚动祖先，连带把 DSH 宿主外框一起上推，顶部栏/侧栏移出
视口、面板底部出现一大片空白。

修改点：`client/src/cockpit.js` 的 `openAc` 与同类的待办定位（`openAttention`/`pendingAttention`）改用
`scrollPanelTo(target, { align: 'center' })`，只操作面板自己的滚动容器（目标工作区里是 `.sa-ck2-drawer-body`），
保留行高亮与键盘聚焦。顺带替换 `client/src/widgets.js` 的文档内锚点跳转和 `client/src/shell.js` 命令面板选项
导航里残留的 `scrollIntoView`，统一走 `scrollPanelTo`。`scripts/render-check.mjs` 增加两条回归：完成条件证据链接
能定位并高亮对应 AC 台账行；带宿主 frame 监控与抽屉几何桩时，AC 证据链接只调用抽屉的 `scrollTo`，不调用
`scrollIntoView`、不改宿主 `scrollTop`。

验证：`node scripts/build-client.mjs`、`node scripts/build-client.mjs --check`、`node --check index.js`、
`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过；
`node --test lib/live/*.test.js` 2181/2181；`node --test scripts/release.test.mjs` 12/12；
`node scripts/render-check.mjs` 773/773（另 1 项既有 skip）；`proto:parity` 155/155、`proto:coverage`、
`proto:values` 通过。`client/src` 中除注释外已无 `scrollIntoView` 调用。

### 完成条件的卡片文字不再与证据链接重叠

背景：目标工作区的「完成条件」卡片同时挂了原型通用的 `cond` / `cond-body` / `cond-label` / `cond-value` /
`cond-detail` / `cond-link` 类名。`prototype-css` 中的 `.sa-proto .cond{display:flex}` 优先级高于面板自己的
`.sa-ck-condition{display:grid}`，把两行网格压成一行图标+文字+链接；较长的条件名被截断，状态「已达成」与右侧证据
链接挤在一起甚至重叠。

修改点：`client/src/cockpit.js` 的完成条件卡片改用独立的 `sa-ck-condition-*` 类名（图标、标题、状态、详情、
证据区），`client/src/style.js` 补齐对应网格、换行、状态配色与证据区样式，不再复用原型 `.cond` 系列规则。
`scripts/render-check.mjs` 新增回归断言，确保卡片元素不再带 `cond-*` 类名且标题/状态/详情/证据结构完整；
`scripts/proto-parity.mjs`、`proto-coverage.mjs`、`proto-pixel.mjs` 同步把条件卡片标记为面板自有形态。

验证：`node scripts/build-client.mjs`、`node --check index.js`、`node scripts/check-keys.mjs`、`npm run types`、
`npm run check:js`、`node scripts/check-method.mjs` 通过；`node --test lib/live/*.test.js`（2181/2181）、
`node --test scripts/release.test.mjs`（12/12）、`node scripts/render-check.mjs`（771/771，另 1 项既有 skip）、
`npm run -s proto:parity`（155/155）、`proto:coverage`、`proto:values` 通过。另用真实 Chrome 对 560px 宽卡片做
computed-style 冒烟：`display:grid`、两行区域 `"icon main" "evidence evidence"`，标签/状态/证据互不重叠。

## [1.8.3] — 2026-12-17

### 收口目标时按工单顶层 goalId 清理遗留的 workflow-held 工单

背景：已收口目标的实施工单会停在 workflow-held 并留在执行队列。真实的 workflow 工单把目标关联放在顶层 `ticket.goalId`，`workflow.goalId` 并不存在，但 `retireHeldTickets` 只认后者；工作流返工查找上一轮候选时也只认后者。

修改点：`lib/live/workflow-run.js` 的 `retireHeldTickets` 与返工候选查找统一按 `ticket.workflow?.goalId ?? ticket.goalId` 匹配目标，兼容旧数据与真实工单。补测试覆盖顶层 goalId 的清理范围（同目标当前尝试、其他节点、其他目标、非 hold 工单不受影响）及返工候选读取。

验证：`node --test lib/live/report-format.test.js lib/live/workflow-run.test.js` 103/103；全量 `node --test lib/live/*.test.js` 2180/2180；`node --test scripts/release.test.mjs` 12/12。

### 历史截断的结构化报告在验证台账与任务交接中显示可读摘要

背景：早期工作流节点与运行交接只保存了报告的前 200/300 字，截断后的 JSON 代码围栏无法解析，验证台账和
任务交接直接把原始 JSON 当成正文展示（「json」「结构化报告」无法阅读）。

修改点：`client/src/util.js` 的 `parseStructuredReport` 在完整 JSON 解析失败后，从截断的围栏/裸 JSON 中提取已知顶层
摘要字段（scope、verdict 等），`structuredSummaryText` 支持评审结论。两类历史数据都继续走原有可读结构化视图，
原始 JSON 只在默认折叠的「查看原始数据」中保留。`scripts/render-check.mjs` 新增截断节点摘要和截断交接摘要回归断言。

验证：`node --test lib/live/*.test.js`（2179/2179）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（768/768，另 1 项既有 skip）；`node --check index.js`、`node scripts/build-client.mjs --check`、
`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过。

### 规格漂移只比较契约冻结的 AC，无关新增规格文件不再让历史验收失效

背景：规格摘要按整个 use-cases 目录计算。目标自己合入一个新增 UC 文件后，已完成目标的契约摘要与最新探测不一致，
所有验证记录被判为「规格已变，待确认」，完成条件也从已达成退回未达成。

修改点：`lib/live/goals.js` 的漂移判定改为只比较契约冻结的 AC 定义（摘要、证据类型、场景类型）；契约外新增文件或 AC
不再触发漂移。确认契约时，若冻结 AC 未变则保留原 specDigest 与修订号，旧记录继续有效；真正修改范围内 AC 时仍判漂移并重建摘要。

验证：`node --test lib/live/*.test.js`（Host 2181/2181），`node --test scripts/release.test.mjs` 12/12，
`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs` 通过；新增回归测试覆盖新增无关 UC 不漂移、旧记录保持通过、范围内 AC 修改仍漂移。

### 开关配色改为打开绿色、关闭黑色、圆钮白色

背景：面板开关沿用原型的浅灰关闭态与深色打开态，用户要求所有开关统一为打开绿色、关闭黑色，圆钮保持白色。

修改点：`client/src/style.js` 覆盖 `.sa-proto .sa-switch` 轨道与圆钮颜色（打开 `#18865a`、关闭 `#111`、圆钮 `#fff`），对设置页与工单详情共用的 Switch 组件生效；`DESIGN.md` 同步配色约定；重建 `client/index.js` 与 source map。

验证：`node scripts/build-client.mjs --check` 通过（34 modules）；`node scripts/render-check.mjs` 767 项通过、1 项既有跳过、0 失败（新增开关三色断言）；`node scripts/check-keys.mjs`、`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs` 通过。

## [1.8.2] — 2026-12-17

### 工作流任务说明使用持久契约的验收项

背景：实跑发现验收器读取持久契约的 acs，派单说明仅读取 acIds；两者不一致时任务说明把冻结外编号当成验收项，报告校验随即拒绝。

修改点：workflowBrief 与报告校验复用同一解析逻辑（contractAcIdsOf），展示编号、标题与预期；method@1 简报明确冻结编号是唯一允许的 acIds / scenarioIds，新增业务 AC 在规格、steps 和测试中落实而不加入冻结数组；新增持久化契约回归。

验证：node --test lib/live/workflow-run.test.js 98/98 通过（含新增回归断言）。

### 保留完整工作流报告并释放未启动的工单预留

背景：AP 导入目标实跑中，需求 JSON 被普通工单的 20000 字符摘要上限截断；工作树创建失败且尚未启动 worker 时，工作流预留未释放。

修改点：工作流报告保留完整内容，超出 100000 字符时明确报错（workflow-run.js / executor.js）；工作树创建失败且尚未启动 worker 时释放预留，已启动和用量未知的运行保持原有核算。新增两项回归。

验证：node --test lib/live/executor.test.js 与 lib/live/workflow-run.test.js 通过（含新增 2 项回归）。

### 驾驶舱列出未关联目标的工单；设置说明目标前缀；旧 Bot 列表与参与目标行不再挤压重叠

背景：Octo SuperAgent 群里未以「目标：」开头的消息会作为独立工单（`goal: null`）进入执行队列，但驾驶舱只渲染目标，这些工单只能在执行队列/执行中里看到；设置里没有说明识别目标需要的「目标：」前缀；成员 → 旧 Bot 左侧列表的长描述会把正文挤到头像下方，参与目标明细行里目标 id 与标题互相重叠。

修改点：
- 驾驶舱（`client/src/cockpit.js`）：从 `engine/goals` 的 `queue` 中筛出无归属工单（`goal` 为空或指向不存在的目标），在目标表下方以「未关联目标的工单」分组列出标题、工单号、Bot、仓库、状态与更新时间；点击打开 Ticket 抽屉；没有目标但存在此类工单时不再显示空态，改为列出这些工单；目标工作区（右侧抽屉打开）时隐藏该分组。`ck2.railNote` 补充「消息须以『目标：』开头」。
- 设置 → 来源（`client/src/settings.js`）：新增 `st.goalPrefixHint` 说明必须以「目标：」或「目标:」开头（或只发「目标」）才会识别为目标，其他消息按普通工单接单。
- 成员 → 旧 Bot（`client/src/style.js`、`client/src/settings.js`）：`.sa-bot-row` 固定不换行、正文 `flex: 1 1 0`；参与目标行把目标 id 固定 `flex: none`，标题放进 `.sa-bot-goal-name` 列内省略截断，不再重叠。
- 重建 `client/index.js` 与 source map。

验证：`node --test lib/live/*.test.js` 2176/2176；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 758/758（1 skipped）；`npm run check:js`、`npm run types`、`node scripts/check-keys.mjs`、`node scripts/check-method.mjs` 通过。

### 成员 → Agent 实例 三个筛选条件并排一行

背景：Agent 实例页的「按目标筛选 / 按岗位筛选 / 按状态筛选」沿用两列字段网格，三个筛选被排成 2+1，第二行大量留白，显得散乱。

修改点：`client/src/style.js` 为 `.sa-field-grid.sa-instance-filters` 设为三列等宽网格，窄容器（≤620px）仍收成单列；重建 `client/index.js` 与 source map。`render-check.mjs` 增加断言确认三个 select 位于同一筛选网格且三列规则存在。

验证：`node scripts/render-check.mjs` 761/761（1 skipped）；构建产物、key 覆盖与 `check:js` 通过。

### 成员 → 岗位库左侧列表去掉“（在用 N）”，保留实例数与在飞任务

背景：岗位库左侧列表每行显示「0 个实例（在用 0） · 在飞任务 0」，「在用 N」与实例数重复，造成视觉噪音。

修改点：`client/src/roles.js` 新增 `members.roles.usageListLine`（`{instances} 个实例 · 在飞任务 {tasks}`），左侧列表行改用它；详情面板「使用与实例」仍沿用带在用数的 `usageLine`。重建 `client/index.js` 与 source map；`render-check.mjs` 增加断言确认列表行不含「在用」。

验证：`node scripts/render-check.mjs` 760/760（1 skipped）；构建产物、key 覆盖与 `check:js` 通过。

### 设置 → 运行 底部只读信息（闸门 / 仓库 / 工作树根目录）不再显示

背景：设置 → 运行 底部用 `KeyValues` 重复展示了闸门、仓库与工作树根目录，这些不是运行开关，不应出现在该分组里。

修改点：`client/src/settings.js` 的 `renderRun` 删除 `rows` 与 `<KeyValues rows={rows} />`；重建 `client/index.js` 与 source map。`render-check.mjs` 补充断言，确认运行分组不再出现这三行只读信息。

验证：`node scripts/render-check.mjs` 759/759（1 skipped）；其余最低检查（构建产物、key 覆盖、`check:js`）通过。

### 流水 → 触发 右侧线程信息改为紧凑排布

背景：线程详情的 5 组「线程信息」沿用可伸展的 `.sa-kv-inline` 网格，每项 `flex: 1 1 220px` 被拉宽，形成 3+2 的稀疏布局，留白多且不紧凑。

修改点：`client/src/thread-detail.js` 给线程信息增加 `sa-kv-compact` 类；`client/src/style.js` 让紧凑变体下 `.kv-row` 按内容宽度排布（`flex: 0 1 auto`），在桌面宽度下一行排下 5 项、变窄自动换行。重建 `client/index.js` 与 source map；`render-check.mjs` 增加断言确认 5 项线程信息使用紧凑样式。

验证：`node scripts/render-check.mjs` 762/762（1 skipped）；构建产物、key 覆盖与 `check:js` 通过。

### 工作流节点从操作台账读取完整运行报告

背景：AP 导入目标 G-000049 实跑中，实施工单停在 workflow-held（已冻结候选）后，控制器只从 engine.state.runs 的摘要索引行取 run.worker.text；索引行不保存 worker 正文，而变更类工单的 report 文本也不在 ticket.links，导致 method@1 报告被误判为「缺少结构化 JSON」，节点停在等待外部处理。

修改点：lib/live/workflow-run.js 的 latestRunOf 优先从已加载的 operations 台账（engine.operations.get(ticket.runId ?? ticket.workflowHold.runId)）读取完整运行记录，台账不可用或尚未落账时回退到索引行。lib/live/workflow-run.test.js 新增 1 条回归：摘要索引行 + operations 完整记录下 workflow-held 实施节点正确成功并推进 gates。

验证：node --test lib/live/workflow-run.test.js 100/100 通过；Host 全量单测 2173/2173、check:js、types、render-check、check-method 均通过。

### 可恢复等待的工作流节点在工单随后交付后自动推进

背景：AP 导入目标 G-000049 实跑时，插件重载与在飞的 draft-requirements 执行重叠：新引擎先 reconcile 把运行标成 interrupted，控制器把节点停在可恢复等待；同一张工单随后仍正常交付报告并变为 closed，但 waiting-external 的 Bot 节点不会再被读取，目标只能靠人工重试节点才能继续。

修改点：lib/live/workflow-run.js 抽出 applyNodeOutcome；对停在 waiting-external 且 lastError.code=run-interrupted 的节点，若同一 ticketId 的工单已离开在飞状态，则按 nodeOutcomeOf 重新求值并推进（成功落工件、结算预留；失败按既有返工分类处理），不重开新尝试，原工单与 run 保留供审计。lib/live/workflow-run.test.js 新增 1 条回归。

验证：node --test lib/live/workflow-run.test.js 100/100 通过；Host 全量单测、check:js、types、render-check、check-method 均通过。

### 工作流目标的完成条件跟随契约终点，已完成时不再显示条件未达成

背景：G-000049 实跑收口在 pr-ready，但面板「完成条件」仍显示「UAT 部署成功 未达成」：确认卡对 GitLab change 工作流展示的是「GitLab MR 必需检查通过，等待授权合并」，而 open() 冻结的仍是 loop 模式的「UAT 部署成功」；该工作流本来只做到 MR 检查通过、不合并也不部署，投影只能把条件判为未达成，与目标「已完成」矛盾。

修改点：lib/live/goals.js 新增 prReadyWorkflowOf / prReadyConditionLabel / doneWhenForGoal，open、promote、setRange 与自举转 loop 都按仓库工作流冻结完成条件——change / investigate-change 的第一条条件是 pr-ready（GitLab 标签「GitLab MR 必需检查通过，等待授权合并」，GitHub 标签「PR 必需检查通过，等待授权合并」）；project() 对 id=pr-ready 以及旧记录里仍叫 uat_deployed_ok 但契约终点为 pr-ready 的条件，在到达 pr-ready / merged / deployed 时记为达成并写明终点，台账不可读时统一显示「工作流终点待核对」。lib/live/engine.js 的 goalDraft 复用同一函数，确认卡与目标记录一致。docs/quickstart.md 同步「完成之后」说明。lib/live/goals.test.js、lib/live/engine-goals.test.js 新增 3 条回归。

验证：node --test lib/live/*.test.js 2176/2176 通过；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run types、npm run check:js、node scripts/render-check.mjs、node scripts/check-method.mjs、node --test scripts/release.test.mjs 均通过。

### 程序节点复核成功时清除旧的等待原因

背景：AP 导入目标 G-000049 实跑中，validate-acs 与 pr-ready 两个程序节点复核转成功后，节点上仍保留上一拍的 lastError（如「AC 验证还没有收口（incomplete）」「等待 MR 流水线完成」），成功节点在台账与面板里带着过期错误。

修改点：lib/live/workflow-run.js 的第 3.5 节程序节点复核成功补丁补上 lastError: null；lib/live/workflow-run.test.js 新增 1 条回归。

验证：node --test lib/live/workflow-run.test.js 100/100 通过；Host 全量单测、check:js、types、render-check、check-method 均通过。

### GitLab 开发工作流核对 MR 后等待合并

背景：GitLab 的 change 工作流原先停在仅支持 GitHub 的检查节点。

修改点：校验 MR、分支、候选提交、最新流水线和必需作业，检查通过后停在待合并状态。

验证：新增 11 个 GitLab 判定用例和 2 个工作流、执行器回归用例，定向运行 352 项通过，另用真实 GitLab MR 只读核验。

补充：按文件名与一级标题识别单用例文档，排除 _TEMPLATE.md；确认卡显示 MR 终点及轮次、工单、Token 上限。定向测试 108 项通过。

### 解决使用问题记录全部条目：通知群绑定、工作流台账、结构化报告、滞留工单与目标页布局

背景：使用问题记录指出八项使用与展示问题：目标缺少可执行的通知群绑定入口（01）；手建目标未利用设置里的群→仓库绑定（02）；工作流台账表格行被 flex 布局破坏、摘要为原始截断文本且内部术语较多（03）；工单详情把结构化 JSON 报告直接当正文粘贴并截断（04）；排队语义把历史 `workflow-held` 工单当作真人待处理（05）；完成条件卡片长文本溢出（06）；目标页底部群内通道/成果包区域冗余、人工入口分散（07）；已完成目标的完成卡片与「沿用范围建新目标」位置不佳（08）。

修改点：
- `lib/live/goals.js`、`lib/live/engine.js`、`client/src/i18n.js`：新增 `goal.notify` 动作与 `setNotifyChat`，候选为 `watchChatIds` 中按 `chatRepos` 匹配本目标仓库的群，拒绝未知群与跨仓群并返回中英文可翻译错误；变更写入目标活动；清除后不回退默认群，并在路由变更后执行通知路由迁移。目标投影列出 `notify.options`，完成目标不再提供修改入口。
- `client/src/cockpit.js`、`client/src/style.js`、`client/src/settings.js`：新建目标弹窗增加通知群选择（唯一匹配默认选中、多群显式选择、可不发通知、换仓库联动），沿用 draftKey 避免重复创建；目标页通知区提供更换/清除入口，文案去掉无法执行的指引；底部群内通道改为头部单一「补充意见」弹窗（保留预设、纠偏类型、历史意见与大文本输入），成果包入口移到头部，移除已完成卡片并把「沿用范围建新目标」放到下一步右侧；完成条件卡片改为两行网格布局并折叠超出证据，长文本可换行；工作流台账改用语义化行与中文阶段/角色/状态标签，增加概览与可展开摘要。
- `lib/util.js`、`lib/live/workflow-run.js`、`lib/live/executor.js`、`client/src/util.js`、`client/src/ticket-detail.js`：解析 JSON 报告并按字段渲染人读摘要与字段视图，原始 JSON 完整保留在「查看原始数据」折叠区；交接摘要不再截断 JSON 对象，运行详情与工单改动区统一使用人读渲染。
- `lib/ticket-status.js`、`client/src/live-ui.js`、`lib/live/workflow-run.js`、`lib/live/engine.js`、`scripts/repair-held-tickets.mjs`：`workflow-held` 归入进行中而非等待真人，新增 `superseded` 终态用于替代的冻结候选；候选重做、目标完成、关闭与启动时清理旧滞留工单；提供默认 dry-run 的历史数据修复脚本（不自动执行）。
- 测试与断言：新增 `lib/live/report-format.test.js`，补充 `goals.test.js`、`engine-goals.test.js`、`ticket-status.test.js` 与 `scripts/render-check.mjs` 的通知群选择、结构化报告、目标页布局、完成卡片移除等断言；重建 `client/index.js` 与 source map。

验证：`node --check index.js`；`node scripts/build-client.mjs --check`；`node scripts/check-keys.mjs`；`npm run check:js`；`npm run types`；`node --test lib/live/*.test.js scripts/release.test.mjs`（2168/2168 通过）；`node scripts/check-method.mjs`；`node scripts/render-check.mjs`（755 通过、0 失败、1 跳过）。

## [1.8.1] — 2026-12-17

### 方法合规投影与界面展示（UC-METHOD-UI / S4）

背景：方法论文档 §7.7（S4）要求把 SPEC 基线、场景覆盖、Red 证据、四维评审与未覆盖项投影到目标/工单，并在驾驶舱、工单详情与设置页展示；不合规或缺失项进入待办机制，旧 Host 缺字段时优雅回退。

修改点：
- `lib/live/compliance.js`：新增共享纯函数 `buildCompliance` / `complianceAttentionOf`，聚合 SPEC 基线、场景覆盖与类型计数、Red 证据、四维评审、未覆盖项/gaps；不合规/缺失项生成 `kind: 'compliance'` 的 attention 项（shadow 仅告警不阻断），不改变 `needsHuman` 既有口径与 `NEEDS_HUMAN_KINDS`。
- `lib/live/goals.js`、`lib/live/engine.js`：`goals.project()`、`workflowView`/`refreshWorkflow()` 与 `ticketView()` 增加可选 `compliance`，仅在启用 method 或存在 spec-v1 数据时返回对象，旧 ac-table/未配置 method 的目标返回 `null`/不返回该字段；`attentionOfGoal` 追加合规待办且不改 needsHuman 判定。
- `lib/live/workflow-run.js`：`review-code` 失败结论（verdict=fail）同样把结构化四维评审（verdict/dimensions/blocking/evidenceRefs）持久化到节点 `outputs.review`，合规投影不再把失败评审显示为未评审或丢失 blocking。
- `lib/live/live-json.js`、`client/src/settings.js`：仓库 method 保存改为递归合并补丁，显式 `null` 删除顶层或嵌套键（`paths`/`checks`/`risk` 等），编辑器发送删除补丁，diff 预览展示编辑后的完整 method，不再被浅合并恢复旧键。
- `lib/live/compliance.js`：H/E/INV 全部行为场景缺 Red 证据都记为 gap 并进入 attention。
- `client/src/cockpit.js`、`ticket-detail.js`、`settings.js`、`i18n.js`、`style.js`：确认卡展示场景证据、适用检查、shadow 告警（warn-box 非阻断）；目标工作区合规卡展示基线/场景列表（类型、证据、覆盖、Red）/风险/检查/四维评审/阻塞项/证据引用/完整未决项；工单详情展示合规与四维评审摘要；设置页展示并编辑仓库 method 配置与 probe 合规报告（diff/快照）；中英词条齐全；390px 换行规则。
- `lib/live/compliance.test.js`、`method-config.test.js`、`goals.test.js`、`engine-goals.test.js`、`api.test.js`、`workflow-run.test.js`、`scripts/render-check.mjs`：补投影字段、attention、needsHuman 不变、H/E/INV 缺 Red 告警、method 删除嵌套键持久化、旧目标 null/旧 Host 回退、失败评审持久化、ticketView/project/HTTP 路由与渲染断言（含工单详情合规区中英文、旧 Host 回退、shadow、390px）。
- 重建 `client/index.js` 与 `.map`（不改 `package.json` 版本与 `CHANGELOG.md`）。

验证：`node --test lib/live/*.test.js`（全量通过）；`node scripts/render-check.mjs`（通过）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/check-states.mjs`。

### 面板自举方法包与本地/CI 方法检查（UC-METHOD-BOOTSTRAP）

背景：按 `docs/plans/methodology-implementation.md` §9.5 / §10 S5 为面板仓库补齐自身方法包，并把内置方法检查固化为本地与 CI 同源闸门。

修改点：
- 新增 `sa-method.json`、`docs/standards/{method,architecture,testing,documentation}.md`、`docs/standards/architecture-baseline.json` 与 `docs/evidence/README.md`。
- 新增 `docs/specs/registry.json` 与首个正式 spec-v1 SPEC `docs/specs/ui/settings-impact.md`（UI-IMPACT，六条场景覆盖 H/E/INV 与人工）。
- 新增 `scripts/check-method.mjs`（读取配置并依次运行 `builtin:spec/trace/architecture/docs`），在 `scripts/gates.mjs` 与 `.github/workflows/ci.yml` 加入同一命令。
- 更新 `AGENTS.md`、`docs/README.md`、`docs/self-development.md` 方法入口与 shadow→enforce 说明，并在 `scripts/check-docs.mjs` 断言入口引用；新增 `lib/live/method-bootstrap.test.js`。
- 未改 `docs/specs/use-cases/*`、`client/src/*`、`client/index.js`、`package.json` 版本与 `CHANGELOG.md`。

验证：
- `node scripts/check-method.mjs`：spec/trace/architecture(skipped)/docs 全部通过。
- `node --test lib/live/method-bootstrap.test.js`：6/6 通过。
- 其余仓库闸门由执行器统一运行（本节点不执行提交/推送/部署脚本）。

### 方法初始化入口与 probe 合规报告（UC-METHOD-INIT）

背景：方法包（sa-method.json、标准/模板/规格注册表、用例规格骨架）需要一个人人可点的初始化入口，仓库探测也需要返回方法合规报告，供自举目标建单与确认卡/仓库卡展示（docs/plans/methodology-implementation.md §7.7/§9，S1）。

修改点：
- `lib/live/engine.js`：新增目标动作 `method.init`，复用 `spec.draft` 的创建/幂等复用/范围修订/审计/自动派发路径；生成的初始化草稿工单正文含有效生效配置的 `sa-method.json`（`checks` 为 spec/trace/architecture/docs 映射、风险 glob 完整）、`docs/standards`（含架构基线占位）、`docs/templates`、`docs/specs/registry.json`、用例规格骨架（frontmatter、十个章节、六列 AC 表与有效编号规则、requireKinds/证据类型）及现有 AC 缺口，并记录 enforce/shadow 模式与后果；`spec.draft` 在 spec-v1 下同样升级为 Method Pack 初始化模板，legacy ac-table 保持旧指令；`probeRepo` 响应新增 `method` 合规报告并相对化错误路径；`goalDraft` 方法字段补 `specKind/probeLevel/gaps/checks`；新增活动 twin `engine.activity.method-init-ticket`、`engine.activity.method-init-revised`。
- `lib/live/goals.js`：bootstrap 目标动作列表加入 `method.init`。
- `client/src/cockpit.js`、`client/src/settings.js`、`client/src/i18n.js`、`client/index.js`：自举页新增「方法初始化」按钮，确认卡展示 digest 方法摘要，仓库探测与目标探测展示方法合规摘要，补齐中英词条并重建客户端产物。
- `lib/live/method-init.test.js`、`lib/live/api.test.js`、`lib/live/engine-goals.test.js`、`scripts/render-check.mjs`：补充初始化正文/幂等/修订/probe 报告/错误 twin、HTTP 动作与 probe 路由、按钮与卡片/探测渲染断言。
- `docs/reference/goal-contract.md`：补充 `method.init` 与 probe `method` 字段兼容说明。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs`（SKIPPED 1 既有跳过）。

### S2 Worker Red 证据上报与 spec-v1 行为场景覆盖校验（UC-METHOD-RED）

背景：方法论文档 §7.4（S2）要求 worker 上报真实 Red（失败测试）证据，执行器持久化带 sha256 的工件并在 implement 节点输出 redEvidence；spec-v1 行为场景须被 Red 覆盖，纯重构/文档/基础设施变更允许为空但需说明原因，且 worker 声明不能冒充程序证据。

修改点：`lib/live/worker-tools.js` 新增 `red` 报告事件与 `superagent_report_red` 工具（`scenarioIds` 非空数组、`command` 非空、`exitCode` 非 0 有限数字、`artifact` 非空），`appendReportEvent` 强校验、`readWorkerReport` 返回按既有上限截断并裁剪的 `red` 列表；`lib/live/attachments.js` 将 Red 记录持久化为 `<stateDir>/artifacts/<runId>/red-N.json` 并记录 `ref/sha256/bytes`，`artifact` 指向边界内可读文件时把经 `sanitizeText` 脱敏、24KB 字节上限裁剪的失败输出写入工件并标记 `truncated`，记录带 `verifier:{kind:'worker'}` 且不进入程序验证台账；`lib/live/evidence.js` 导出 `clipBytes`；`lib/live/executor.js` 的 `normalizeReport` 保留有上限的 `red` 列表并更新 method brief 文案；`lib/live/workflow-run.js` 的 implement 节点（method@1 change）在成功与 workflow-held 两条路径统一校验：spec-v1 报告触及的 H/E/INV 行为场景须被带持久化身份且 `verifier.kind='worker'` 的 Red 覆盖，无可测行为场景时无 Red 须给出非空 `redExemptReason`，成功后 `outputs.redEvidence` 记录持久化 Red 列表，缺项沿用 `workflow.method-report-missing-fields` 与 `report-invalid` 路由，旧模板行为不变；同步更新 brief 提示。

验证：`node --test lib/live/*.test.js`（2067 项全部通过，含新增 worker-tools/attachments/executor/workflow-run Red 正反例）；

### S2 Method 提示段与节点结构化产物（method@1）

背景：方法论文档 §7.2 要求 Method Pack 以独立提示段注入 worker，并要求 design/draft、implement、review-code、investigate/re-verify 产出可严格校验的结构化 JSON；旧模板与无方法配置仓库必须保持兼容。

修改点：`lib/live/prompts.js` 新增 `PROMPT_ORDERS.method=130`、`PROMPT_SECTION_NAMES.method` 与优先级说明；`lib/live/executor.js` 新增 `methodBriefOf` 并在 `workerBrief`/DSH 与 CLI 提示段注入摘要（仅显式方法配置或 spec-v1/非默认契约摘要时生效，legacy ac-table brief 不变）；`config.js`/`repos.js` 记录显式 method 配置标记；`goals.js` 冻结 SPEC 章节；`workflow.js` 新增 `change@4`、`validation-only@2`、`investigate-change@2`、`converge@3` 并标记 `reportSchema: 'method@1'`，旧版本保持原样；`workflow-run.js` 为新模板输出各角色 JSON 契约，严格校验唯一行首 ```json 围栏、缺字段/维度/场景覆盖与四维评审矛盾，缺项走现有失败路由，implement 变更报告同样校验；`client/src/i18n.js` 补充中英文 reason key 并重建 `client/index.js`。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js` 通过；`node --test lib/live/*.test.js`（2058 项，修正原 goals 用例为新默认模板 method@1 报告后全通过）；`node scripts/render-check.mjs` 见执行结果。

### 目标协同事件唤醒与目标收口：工作流节点事件入队、协调者受控唤醒与目标完成/停止联动

背景：工作流节点成功、失败、交付与目标终态不会进入目标协同队列，协调者无法被受控唤醒或失败重排；目标完成时不会生成/验收结论包关闭协同，停止时也不会暂停保留现场；目标工作区与协同视图缺少协调者运行状态、token 用量、成员任务与近期事件/结论展示。

修改点：`lib/live/collab-exec.js` 新增工作流节点快照与事件桥接（`workflow.node.succeeded/failed/waiting-human/waiting-external`、`workflow.delivery`，`mergeKey` 含节点/状态/iteration/attempt，等待事件仅审计不唤醒），关联任务统一经 `engine.updateCollaborationTask()` 同步成员实例任务、后继任务就绪、task.* 事件与自动派单；`lib/live/workflow-run.js` 在 `advanceWorkflow()` 首尾比较节点状态并在 finally 中调用桥接，且对会立即被 `applyRework`/返工重置或建单失败改回的节点失败路径记录失败快照（失败不阻断主流程）；`lib/live/coordination.js` 的 `recordEvent` 支持 `pending:false`；`lib/live/engine.js` 新增幂等 `syncGoalCollaborationTerminal()`（done 时记录 `workflow.goal.completed`、按策略自动验收已有 submitted 结论、提交/自动验收结论并关闭协同，无已采纳计划或任务未收尾时保留待处理；blocked 时记录 `workflow.goal.blocked` 并暂停协同保留现场、不自动验收；stopped 时暂停协同保留现场，resume 时恢复），接入 `goal.stop`/`goal.close`/`ac.confirm`/`workflow.accept` 与 `goalTick` 兜底，自动唤醒检查预算上限并扩展 `_goalCollaborationSummary()`/`_coordView()` 的 budget、协调者运行、成员任务与近期事件/结论；客户端 `client/src/coordination.js`、`client/src/cockpit.js`、`client/src/style.js` 展示运行状态（含 succeeded 映射）、用量/预算、事件、结论与成员任务并补齐中英词条，旧数据/旧 Host 安全回退；新增 `lib/live/collab-goal-sync.test.js`（含 `advanceWorkflow()` 真实入口失败返工路径与目标阻塞路径），扩展 `scripts/render-check.mjs` 断言并重建 `client/index.js`。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs`、`node --test lib/live/*.test.js` 通过（含新增 `collab-goal-sync.test.js` 7/7）。

### 契约冻结方法字段与目标方法预检（UC-METHOD-CONTRACT）

背景：方法配置（methodProfile/methodDigest/风险）与 AC 场景类型（H/E/INV）需要进入目标契约与节点输入摘要，避免方法或风险变化后旧验证结果被静默沿用；开启目标前也需要按方法模式诊断 spec-v1 规格完整性与高风险自主推进（docs/plans/methodology-implementation.md §5.4/§7.1，S1）。

修改点：
- `lib/live/verification.js`：`buildContract` 产出 `methodProfile`/`methodDigest`/`risk`，AC 增加由编号后缀派生的 `kind`（旧 AC 不新增字段），`acDigest` 输入与结果不变。
- `lib/live/specs.js`、`lib/live/goals.js`、`lib/live/workflow.js`、`lib/live/workflow-run.js`：spec-v1 探测记录暴露 SPEC `risk/status/version/path`；契约写入方法字段与作用域最高风险，确认目标/范围时同步刷新；`methodDigest` 进入 `nodeInputDigestOf` 与派发工单输入摘要（缺省不改变旧摘要）。
- `lib/live/engine.js`：`autonomyPreflight` 增加方法检查项（`method-spec`、`method-risk`）；`goalDraft` 返回方法、SPEC 列表、场景（含 kind）、风险、适用检查与未决/缺口项；`openGoal` 在 enforce 且 spec-v1 非完整时拒绝 workflow 目标并诊断缺失项，shadow 仅告警，legacy ac-table 不新增拦截；H 风险 + 自主推进默认要求 `allowHighRisk`。
- `client/src/cockpit.js`、`client/src/i18n.js`、`client/index.js`：确认卡展示方法/风险/SPEC/场景/适用检查/未决项，enforce 阻断禁用启动并给出说明，shadow 告警提示。
- `lib/live/method-contract.test.js`、`scripts/render-check.mjs`：补充契约、摘要、预检与确认卡渲染断言。

验证：`node --test lib/store.test.js lib/live/*.test.js` 2045/2045；`node scripts/render-check.mjs` 通过（SKIPPED 1 既有跳过）；`node scripts/check-keys.mjs` 通过；`npm run types`、`npm run check:js` 通过；`node --check index.js`、`node scripts/build-client.mjs --check` 通过。

### 支持全局与仓库级 method 配置归一化、保存校验与生效投影

背景：UC-METHOD-CONFIG 要求 `live.json` 支持全局 `method:{profile,mode}` 与 `repo.method` 覆盖（profile、paths、checks、risk、mode），并在保存与读取期保持硬约束与失败关闭语义。

修改点：新增 `validateMethodOverride` / `resolveEffectiveMethod` 与共享相对路径校验；`config.js`、`repos.js` 按「系统硬约束 > repo.method > 全局 method > 内置默认」归一化并投影 `method.profile/mode`，保留非法全局/仓库 method 供 probe fail-closed 报错；`live-json.js` 对全局与仓库方法补丁做白名单与路径校验、归一化 `specs.dir`/`path`，拒绝 `ac-table` 携带 `method.paths.registry` 及同一请求内显式给出的 `specs` 与 `method.paths` 冲突（已持久化的归一化路径不算显式请求冲突），保存继续走写前快照与历史 diff；`specs.js` 的 ac-table/spec-v1 探测消费 `effectiveMethod.specs`，方法配置非法时输出“方法配置非法”；`method/check.js` 的方法参数强制硬约束。保持缺省 `specs.kind='ac-table'` 兼容。

验证：`node --test lib/live/method-config.test.js` 9/9；`node --test lib/live/*.test.js` 2039/2039、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs`、`node --test scripts/release.test.mjs` 12/12 均通过。

### 工作流节点经目标协同岗位实例派单执行，计划任务与节点互链去重

背景：工作流节点建单只走旧 Bot 库，不带协同与岗位实例关联；执行器只对带 `ticket.collaboration.instanceId` 的工单构造虚拟 Bot，缺少只读执行约束、运行次数预算与实例运行回写；协同计划任务与工作流节点互不关联，自动派单会提前给节点任务建单导致重复工单或绕过工作流控制。

修改点：新增 `lib/live/collab-exec.js`，提供按（协同，任务）串行的互斥锁、节点↔任务匹配（`nodeId` > `taskRole` > 岗位映射）、可用岗位实例选择、节点协同解析、任务与工单双向链接及采纳幂等；`lib/live/workflow-run.js` 在目标有活跃协同且未显式指定旧 Bot 时按岗位实例派单，写入 `ticket.collaboration`（collaborationId/planId/taskId/instanceId/roleId/roleVersion/instanceTaskId/nodeId）并关联实例任务，缺实例/岗位停用明确进入等待改派；`lib/live/dispatch.js` 识别协同实例虚拟 Bot `instance:<id>`，跳过旧 Bot 仓库候选范围过滤；`lib/live/coordination.js`、`lib/live/coordination-run.js` 与 `lib/live/engine.js` 支持计划任务 `nodeId`/`taskRole` 字段与双向查询 `taskLinks`，`autoDispatchCollaborationTasks` 跳过已映射工作流节点的任务，`dispatchCollaborationTask` 在同一锁内拒绝绕过工作流单独建单；`lib/live/executor.js` 与 `lib/live/worker.js` 为协同调查/审阅岗位开启只读工具拒绝（保留 `checkDeliverable` 硬闸门），启动前检查 `maxTokens` 与 `maxRuns`，统一结算实际 tokens 与 `runs: 1` 并回写实例运行记录、实例任务状态与计划任务状态；`client/src/i18n.js` 补两条新错误码中英文词条并重建 `client/index.js`；补充 coordination、workflow-run、dispatch、executor、worker 测试。

验证：`node --test lib/live/*.test.js` 2138/2138 通过；`node scripts/check-keys.mjs`、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/render-check.mjs` 通过；`node --test scripts/release.test.mjs` 12/12 通过。

### 内置 method 闸门检查与执行器自动并入（UC-METHOD-CHECKS）

背景：S3 需要把方法检查接入闸门阶段，让 trace / architecture / docs 三类内置检查与仓库命令覆盖真正阻断不合格工作树（docs/plans/methodology-implementation.md §7.5）。

修改点：
- `lib/method/check.js`、`lib/method/index.js`：新增 `checkTrace`（spec-v1 场景覆盖、未知 ID、未覆盖、testGlobs 与声明 acIds 闸门的 acResults 证据，非 spec-v1 确定性跳过）、`checkArchitecture`（import 方向/分层规则、循环依赖、baseline 仅放行既有违规并报告新增/失效违规，无规则跳过）、`checkDocs`（changelog.d 碎片格式与背景/修改点/验证小节、docs/README 本地链接、evidence.dir 约定）；统一返回确定性排序的 `file:line` 诊断，配置错误不抛异常。
- `lib/method/sa-method.v1.js`：method 覆盖扩展 `scenarios.testGlobs`、`architecture`（baseline/rules 最小 DSL）、`evidence.dir`；`checks.*` 校验为对应 `builtin:*` 或仓库命令，拒绝禁用值与错配 builtin。
- `lib/live/executor.js`、`lib/live/repos.js`、`lib/live/config.js`：按仓库有效 method 在闸门阶段（执行/续跑/发布）自动并入 `method:spec/trace/architecture/docs`，`checks.*` 仓库命令在候选工作树执行并记录退出码/输出/耗时；`enforce` 失败走现有 `gate_failed` 人工等待路径阻止提交/推送/交付，`shadow` 只记录告警不阻断；未显式配置 method 的仓库行为不变，既有 `acIds`/`acResults` 契约不变。
- `lib/live/method-check.test.js`、`lib/live/method-config.test.js`、`lib/live/executor.test.js`：补充三类检查正反例、method 配置校验与执行器自动并入/命令覆盖/失败阻断/shadow/旧仓库回归用例。

验证：
- `node --test lib/live/method-check.test.js`：10/10 通过。
- `node --test lib/live/method-config.test.js`：10/10 通过。
- `node --test --test-name-pattern="method|legacy ac-table" lib/live/executor.test.js`：5/5 通过。
- 全量闸门由执行器运行（本节点未运行部署/导出脚本）。

### 工作流模板输入摘要纳入风险等级并补齐四维评审路由断言（UC-METHOD-TEMPLATES）

背景：方法论 §7.3（S2 / UC-METHOD-TEMPLATES）要求节点输入身份由契约修订、spec、方法和风险共同决定；风险变化必须让成功节点失效重开，同时旧契约摘要保持兼容。模板版本、四维评审严格解析与失败路由已在既有实现中落地，本票补齐风险摘要缺口并用端到端测试锁住三类路由与候选绑定。

修改点：`lib/live/workflow.js` 的 `nodeInputDigestOf` 接收可选 `risk`，按去空白大写归一化后仅在非空时进入 canonical JSON（缺省/空值保持旧摘要不变）；`lib/live/workflow-run.js` 的 `inputDigestsOf` 从 `contract.risk` 传入。`lib/live/method-contract.test.js` 补充风险摘要稳定性、归一化、与旧摘要兼容及 `inputDigestsOf` 透传断言；`lib/live/workflow-run.test.js` 补充 method@1 四维评审端到端断言：代码缺陷 FAIL 经 `advanceWorkflow` 回到 implement 新一轮并携带上一候选、结构非法/缺维度走 `waiting-external`、业务歧义回 `draft-requirements` 等人工、评审结论绑定候选且换候选后旧评审失效重开。`change@4`、`validation-only@2`、`converge@3`、`investigate-change@2` 及旧版本保留、未知版本拒绝沿用既有实现，不重复修改。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（34 modules，产物最新）、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js` 通过；`node --test lib/store.test.js lib/live/*.test.js` 2062/2062 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 通过（1 项既有预期 skip）。未改客户端源码，无需重建 `client/index.js`。

### 新增方法协议基础常量与 SPEC 文档解析

背景：方法协议此前只停留在文档约定，SPEC 文档的 frontmatter、十节必备章节与场景表缺少统一的机器可读解析入口（docs/plans/methodology-implementation.md §5.1/§6.4，S0）。

修改点：新增 `lib/method/sa-method.v1.js` 与 `lib/method/index.js`，提供 `sa-method/1`、`sa-method@1` 协议常量、深度冻结的 `METHOD` 默认值以及 `validateMethodConfig`（缺省取默认，未知 protocol/profile fail-closed 并带字段与值，合法配置深合并且不污染入参或 `METHOD`）；在 `lib/live/specs.js` 新增 `parseSpecDoc`，解析零依赖 YAML 子集 frontmatter、校验十节必备章节（支持标题别名、忽略 fenced code 块中的标题）、复用六列 AC 表解析并将错误行号换算为文档绝对行号，永不抛底层异常；保持 `parseAcTable` 行为不变。新增 `lib/live/method-spec.test.js` 覆盖 AC-METHOD-PACK-01/02/03。不改 Host 路由、客户端源码与构建产物，不升版本、不改 CHANGELOG。

验证：`node --test lib/live/method-spec.test.js` 8/8；`node --test lib/live/*.test.js` 2013/2013；`node --test scripts/release.test.mjs` 12/12；`npm run types`、`npm run check:js`、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`、`node scripts/check-docs.mjs` 均通过；`node scripts/gates.mjs` 14/14 闸门通过。

### 目标开启/推进自动接入协同与协调者，补齐四类内置岗位映射与目标协同摘要

背景：开启或推进目标时不会自动创建/复用协同与内置协调岗实例；仓库缺协同策略配置、内置实施岗与 taskRole/lifecycleStage→岗位映射，目标投影与工作区也没有协同、协调者、实例与策略摘要。

修改点：`lib/live/repos.js` 与 `lib/live/live-json.js` 新增 `workflow.coordination`（`enabled` 与 `policy`）、`workflow.nodeRoles`、`workflow.stageRoles` 的归一化与保存校验；`lib/live/roles.js` 新增内置实施岗 `role-builtin-implementer`、任务/阶段岗位映射与 `resolveNodeRole`、实例 `scope.bind`；`lib/live/dispatch.js`/`executor.js` 在真实派单路径附带 `nodeRole` 并传入角色库，显式映射到内置岗位不再误报 blocked；`lib/live/coordination.js` 新增 `effectiveCoordinationPolicy`（目标 autonomy 与仓库配置取更严格交集）；`lib/live/engine.js` 在 `openGoal`、`goal.open`/`goal.resume` 与 `goalTick` 兜底自动创建或复用协同、绑定并跨协同重绑协调者实例 scope，补充协同预检诊断，目标投影输出 `collaboration` 摘要（`latestEvent.at` 回退 `createdAt/updatedAt`）；`lib/live/goals.js` 投影带出 `collaboration`；客户端 `client/src/cockpit.js` 新增目标工作区协同摘要（`null` 空态、旧 Host `undefined` 整块不渲染、跳转协同/实例、中英词条）与 `style.js` 样式，并重建 `client/index.js`；同步 `docs/pages.md`、`docs/reference/goal-contract.md` 与测试。

验证：`node --test lib/live/goal-collab-attach.test.js` 9/9 通过；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/render-check.mjs` 通过；`node --test lib/live/*.test.js` 2134/2134 通过。

### 验证台账收紧与自主推进边界（UC-METHOD-VERIFY / S3）

背景：方法论文档 §7.6（S3）要求验证记录必须可定位、可绑定，并收紧自主推进自动写入 AC 验证记录的前置条件，避免纯文字说明、未部署的 UAT 或不合格评审被当成程序/人工通过证据。

修改点：
- `lib/live/verification.js`：契约场景 kind 由契约显式值或 AC 编号后缀在服务端派生，拒绝记录自报或与契约不符；单测/契约通过记录必须包含可定位测试/断言引用、闸门 acResults 工件（名称身份或摘要+字节数）或 trace 命中，纯说明文字拒绝；UAT 通过记录必须携带真实部署/环境绑定并校验 environment/commit/deploymentKey 与契约一致；人工 AC 只接受 human；新增可选 `traceRef` 校验与持久化；`normalizeVerification` 落盘 acKind/traceRef/部署绑定字段，`validateVerification`/`importVerifications` 支持 `{deployment, trace}` 且保持整批原子拒绝；`evaluateAcs` 口径不变。
- `lib/live/gate-evidence.js`：UAT 闸门通过只有在部署绑定与候选/环境匹配时才落账并写入部署绑定字段，部署前留给 full-verify。
- `lib/live/workflow-run.js`：`autoVerifyAcs` 收紧为四维评审严格通过、候选/specDigest/契约修订一致、最近 gates run 完整 `method:trace` builtin 通过（从 operations 读取完整 run.gates，摘要回退保持等待）、仅单测/契约自动通过；人工永不自动；UAT 默认关闭，开启 `allowUatAutoVerify` 仍要求已部署工单与真实部署绑定 + full-verify 工件；H 风险默认不自动通过，开启 `allowHighRisk` 仍要求 gate acResults 或 full-verify 工件与 trace 命中；缺数据保持等待。自动记录经收紧后的 validateVerification 校验，落盘 autonomy 工件与可定位证据引用。
- `lib/live/verification.test.js`、`lib/live/autonomy.test.js`、`lib/live/goals.test.js`、`lib/live/api.test.js`：新增 UC-METHOD-VERIFY-01/02 正反例与真实摘要路径回归测试，更新既有 fixture 使其满足可定位引用与 UAT 部署绑定规则。

验证：`node --test lib/live/*.test.js`（2090 项全部通过）；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs`。

### Method Registry S0：spec-v1 仓库校验与 builtin:spec 检查器

背景：Method Pack 的 spec-v1 仓库需要可复现的 registry/frontmatter/场景/链接校验，面板探测与后续执行器闸门必须共用同一套判定。

修改点：
- `lib/live/specs.js`：`probeSpecRepo` 按 `repo.specs.kind` 分支，新增 `spec-v1` 分支（`probeSpecV1` / `validateSpecV1Core` / `validateSpecV1Tree`）：递归扫描 `specs.path` 下 SPEC，校验 registry、frontmatter 一致性、ownership 唯一、场景 ID 全局唯一、`requireKinds`、至少 5 条 AC 与至少 1 条「人工」AC、`Superseded` 替代者、本地 Markdown 链接与仓库内路径，返回 `specs`/`acCount`/`acs`/`uses`/`digest`/`gaps`/`error`/`methodProfile`/`methodDigest`，使用按 ref sha 的缓存并在 ref 或输入变化时失效；`ac-table` 分支保持不变。
- `lib/live/live-json.js`：`specsOrThrow` 接受 `spec-v1`，校验 `specs.path` 与 `specs.registry` 为仓库内相对路径并补默认值；未知 kind 仍拒绝。
- `lib/live/repos.js`：`normalizeSpecs` 保留 `spec-v1` 的 `kind`/`path`/`registry`/`idPattern`。
- `lib/method/check.js`：新增纯检查器 `checkSpec`（`builtin:spec`），复用共享校验核心并输出 `file:line` 诊断；`lib/method/index.js` 导出，加入 `tsconfig.check.json`。
- 测试：新增 `lib/live/method-registry.test.js`、`lib/live/method-check.test.js`，扩展 `lib/live/live-json.test.js` 与 `lib/live/repos.test.js`。

验证：`node --test lib/live/*.test.js` 全部 2030 项通过（含新增 17 项）；`npm run check:js`、`npm run types` 通过。

### 修复验证台账、完成条件、成果包与工单详情信息架构（问题 03/13/15/17/18/20）

背景：使用问题记录中，驾驶舱验证台账信息层级混乱且出现未翻译 key（03）；完成判定区重复且证据不可读（13）；成果包三列各说各话、证据重复无编号（15）；任务交接先显示机器元数据（17）；改动内容重复显示仓库配置（18）；任务交接 run 链接点击无效果（20）。按 UC-FIX-LEDGER 逐项修复并补回归。

修改点：
- 验证台账：拆分「契约范围」与「候选版本」，确认按钮紧邻候选字段并注明仅绑定被测版本；补齐 `ck.wf.node.source.*` 与未知来源兜底；节点/AC 清单改为带表头语义化表格，长摘要默认折叠可展开；Host `goals.js` 条件证据补 `acId/label` 供 AC 钻取。
- 完成条件：可见标题与只读标识；单 UC 时展示层合并重复的全局/UC 条件并聚合证据类型与完整 tooltip；内部 AC 钻取聚焦高亮台账行；已完成目标收敛重复区块。
- 成果包：按 AC 逐行清单（编号/要求/结论/证据），保留后端 label 并按 AC+类型+工单去重；内部 AC 链接关闭弹窗后定位台账行，补齐复制导出入口；范围置顶、轮次预算折叠。
- 任务交接与工单详情：交接摘要、改动/产物、未决、下一步前置且长摘要可展开；目标显示标题；技术追溯默认折叠；报告型节点不提示缺候选；改动内容移除仓库配置五项，仓库名仅保留页头；run 链接页内展开运行记录、定位高亮目标行并用 replace 保留返回路径，带 run 深链与缺失提示均生效。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js` 通过；Host `node --test lib/live/*.test.js` 2121/2121；`node scripts/render-check.mjs` 734/734。

### 通知群路由隔离、存量迁移与统一群消息模板（UC-FIX-NOTIFY）

背景：修复使用问题 04、05（`docs/specs/use-cases/fix-notify.md`）：目标派生工单丢失来源群导致消息串群、发送前缺少目标归属校验、存量 pending 通知无法修正、群通知缺少目标/工单摘要与统一模板、报告类消息直接透传 worker 原文。

修改点：
- `lib/live/executor.js`：`injectTicket` 在 `goalId` 存在时解析目标 `chatId`，不再回退 `watchChatIds[0]`；目标无来源群留空；直接群消息仍按显式来源路由；报告完成消息与 `replyToSource` 改走统一渲染器与发送守卫；工单持久化节点/阶段摘要。
- `lib/live/notify.js`：新增纯函数 `resolveNotifyRoute`（目标 `chatId` 为权威、仓库/`chatRepos`/允许群校验、失败带原因）、中英文通知字典与中文阶段名、`renderNotice` 两列字段表模板（空字段跳过、长度上限、脱敏、纯文本降级）、`summarizeReport`/`renderReportNotice` 报告摘要化、`planNotifyRoutingMigration`/`applyNotifyRoutingMigration` 幂等迁移计划；事件数据补目标/工单/节点摘要。
- `lib/live/engine.js`：统一发送守卫 `sendGuardedNotice` 覆盖目标消息、停滞/阻塞提醒、评审回复、通知队列与 `notifyReply`；拒发不调用发送客户端，写入 `notify.json` 拒发记录并派生面板待办；`pumpNotifications` 前执行幂等迁移；评审/目标消息仅在发送成功后推进标记。
- `lib/live/outbox.js`：`notify.json` 兼容新增拒发记录/解析与待发事件目标字段，保留旧 schema 可读。
- `lib/live/workflow-run.js`、`lib/live/goals.js`、`lib/live/config.js`：节点派生工单显式传 `goal.chatId`；目标投影暴露通知群绑定状态；通知语言配置兼容。
- `client/src/cockpit.js`、`client/src/i18n.js`、`client/index.js`：目标面板展示「未绑定通知群/通知群不可用」提示（中英文），并重建构建产物。
- `lib/live/notify.test.js`、`lib/live/executor.test.js`、`lib/live/engine-goals.test.js`：补路由解析、错配拒发与可观测记录、停滞/阻塞提醒不推进标记、迁移幂等与备份、模板/摘要/脱敏/中英文断言。

验证：`node --test lib/store.test.js lib/live/*.test.js`（2113/2113 通过）；`node --check index.js`；`node scripts/build-client.mjs --check`（34 modules，1462090 bytes）；`node scripts/check-keys.mjs`；`node scripts/render-check.mjs`；`npm run types`；`npm run check:js`。

### 修复运行时健壮性：宽松 JSON 围栏提取、退出核对放行与工作流可恢复等待

背景：design/investigate/review 的结构化 JSON 围栏提取各写一套且过严（缩进、附加标签、前置坏示例都会失败）；`/ticket/:id/run` 在未核对中断退出时先回 202 再异步失败，且没有核对放行入口；工作流节点在 `dispatching` + 工单 `ready` + run `interrupted/stopped` 时无限停在等待核对。

修改点：`lib/util.js` 新增共享 `parseLastJsonFenceObject`（缩进围栏、`json` 附加标签/大小写、忽略前置坏块、取最后一个可解析对象，缺块/全坏区分报错），`lib/live/workflow-run.js` 的 legacy/method@1 design、investigate 与 review verdict 统一改用并放宽冲突提示；`lib/live/engine.js` 新增 `acknowledgeInterruptedRun` 审计（不改写旧 run），`index.js` 新增 `POST /engine/ticket/:id/acknowledge-run` 并在 `/run` 启动前同步预检返回 409 `run_exit_unverified`；`lib/live/workflow-run.js` 将可恢复等待建模为 `waiting-external`（`workflow.ticket-run-interrupted-waiting`），由现有 `workflow.retry` 重开新尝试；面板工单详情增加「核对并放行」内联表单与审计展示，核对后主操作变为「重新运行」，补齐中英文文案并重建 `client/index.js`。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过；`node scripts/check-keys.mjs` 通过；`npm run check:js` 通过；`node --test lib/live/*.test.js` 2125/2125 通过；`node scripts/render-check.mjs` 通过；`node scripts/check-method.mjs` spec/trace/architecture/docs 全部 ok；`node --test scripts/release.test.mjs` 12/12 通过。

### 修复历史通知重复推送：去重事实与 500 条投递台账解耦并补运营清理入口（UC-FIX-NOTIFY-DEDUPE）

背景：修复 `docs/specs/use-cases/fix-notify-dedupe.md`（UC-FIX-NOTIFY-DEDUPE）。`notify.json` 的 `items` 台账按 500 条裁剪，而 `deriveNotifyEvents` 每拍从 `baselineAt` 全量重新派生并用 `items` 判重；超过 500 条历史事件后最早的 key 被裁掉，下一拍重新入队并滚动重推。同时缺少运营批量清理 pending 历史通知的入口。

修改点：
- `lib/live/outbox.js`：`notify.json` 新增持久 `seenKeys`（去重事实，独立于 500 条展示/投递台账，裁剪只动 `items`）与 `dedupeMigrated` 持久标记；`enqueue`/`seed` 以 `seenKeys ∪ items` 判重并同步写入；旧文件迁移在同一原子保存中完成全量派生 key 吸收，避免崩溃重启后半迁移状态重推；新增 `clearPending` 只把 `pending` 置 `dropped`（附原因/操作者/时间）、先写 `notify.json.bak-*` 备份并记录 `lastClear`，幂等且不动 `sent`/`failed`/`unknown`/`sending`/`seeded`。
- `lib/live/engine.js`：`pumpNotifications` 无 `baselineAt` 时仅 seed 不发送；有 `baselineAt` 且未迁移时先 `absorbSeen` 吸收历史 key 再入队；新增 `clearPendingNotifications`；`notifyView`/状态暴露 `lastClear`。
- `index.js`：新增 `POST engine/notifications/clear-pending`，校验 `reason`/`ids`，操作者取鉴权 peer，返回清理数量、备份与计数；新增中英文错误文案。
- `client/src/settings.js`、`client/src/live-model.js`、`client/src/i18n.js`、`client/index.js`：通知设置区新增「清理待发历史通知」入口（数量确认、取消、禁用/空态、加载态、成功/失败状态，`role="status"`/`role="alert"`），中英文文案齐备；重建 `client/index.js`。
- 测试与文档：`lib/live/outbox.test.js`、`lib/live/engine-notify.test.js`、`lib/live/notify.test.js`、`lib/live/api.test.js` 覆盖 >500 事件多拍 pump 幂等、first-enable seed 只 seed 不发送、legacy 崩溃迁移、清理幂等与备份/sent-failed 保留、路由校验与鉴权；`scripts/render-check.mjs` 覆盖面板清理确认/取消/失败/成功与禁用空态。

验证：`node --check index.js`；`node scripts/build-client.mjs --check`（34 modules，1505135 bytes）；`node scripts/check-keys.mjs`（2016 literal keys、693 Host reason codes）；`npm run types`；`npm run check:js`；`node --test lib/store.test.js lib/live/*.test.js`（2153/2153 通过）；`node --test scripts/release.test.mjs`（12/12 通过）；`node scripts/render-check.mjs`（750 通过、1 skip）；`node scripts/check-docs.mjs`；`node scripts/check-method.mjs`；`proto:parity`/`proto:coverage`/`proto:values`/`check:states`/`check:routes`。

### 修复状态映射、视觉区分、队列计数、Bot 归属与完成态口径（UC-FIX-STATE）

背景：修复使用问题 02、08、10、11、12、14（`docs/specs/use-cases/fix-state.md`）：`workflow-held` 前后端映射不一致且交接误用额度冻结文案；执行中与已完成缺少独立语义视觉；队列计数前后端双源；operations 台账中的 Bot 未贯穿队列/目标/成员泳道/协作链历史；done 目标仍显示「第 N / M 轮」、误报未判定完成条件且仍显示自主推进中，完成页留白松散。

修改点：
- `lib/ticket-status.js`（新增）：Host/Client 共享状态契约，`workflow-held -> waiting`，未知状态统一兜底 `working` 并只告警一次，显式列出 run-level 豁免状态与可写 Ticket 状态清单。
- `lib/live/engine.js`、`lib/live/goals.js`、`lib/live/operations.js`：`stageOf`、队列计数与投影共用共享映射；`ticketBots`/`allRunsOf`/`botOfTicketsOf` 统一从 operations 台账最新带 Bot 的 run 解析归属（含终态，回退 `state.runs`）；`goalContext`、队列、目标工单与详情一致；`nextAction`/`doneWhen` 复用已解析完成条件并处理 delivery 豁免。
- `client/src/live-ui.js`、`client/src/ticket-detail.js`、`client/src/cockpit.js`、`client/src/execution.js`、`client/src/cockpit-model.js`、`client/src/style.js`、`client/src/i18n.js`：补齐 `workflow-held` 中英文标签/视图与交接专用文案；新增独立状态语义 token 与卡片/列头/节点状态图形（reduced-motion 下静态可辨）；顶部摘要、筛选、分组同源计数；成员泳道含 `workflow-held` 当前持有与终态历史计数，协作链展示历史参与；done 目标显示「第 N 轮完成」、`AutonomyStrip` 终态只读、`DoneSheet` 收紧；重建 `client/index.js` 与 `.map`。
- 测试：新增 `lib/live/ticket-status.test.js`，补充 `operations.test.js`、`cockpit-model.test.js`、`engine-goals.test.js`、`goals.test.js`、`goals-i18n.test.js` 与 `scripts/render-check.mjs` 断言。

验证：`node --test lib/store.test.js lib/live/*.test.js`（2119/2119 通过）；`node --test scripts/release.test.mjs`（12/12 通过）；`node --check index.js`；`node scripts/build-client.mjs --check`（34 modules，1468173 bytes）；`node scripts/check-keys.mjs`；`npm run check:js`；`node scripts/render-check.mjs`（711 项通过，1 项既有 UAT 用例跳过）。

### 布局、队列抽屉、输入焦点与 toast 修复（UC-FIX-LAYOUT）

背景：使用问题记录指出六项界面问题：目标标题被三个操作按钮挤压（01）；顶部队列抽屉会导航回驾驶舱并丢失原页面与目标（06）；输入框与 Select 聚焦出现双层轮廓（07）；工单抽屉吸顶标签栏上方露出滚动内容且分区跳转偏移未计入标签栏高度（09）；执行队列顶部执行器区块冗余并保留手工建单入口（16）；检查 toast 在深色主题下深底深字且文案含内部术语（19）。

修改点：
- `client/src/cockpit.js`、`client/src/style.js`：目标标题独占一行、三个操作按钮另起一行并允许换行；工单抽屉顶部间距移到首内容并在抽屉内按标签栏实际高度计算跳转偏移。
- `client/src/shell.js`、`client/src/cockpit.js`：队列抽屉提升为壳层浮层，顶栏按钮只切换开关不导航；跨 tab 与旧 `execution` 深链仍可打开，关闭仅清理 `queue` 参数；接入焦点陷阱、Esc/遮罩关闭、焦点归还与背景 `inert`/`aria-hidden`；导航到工单时焦点交给目标页。
- `client/src/controls.js`、`client/src/prototype-css.js`、`client/src/style.js`：Input/Select 移除原型控件类并统一由包装层绘制唯一焦点轮廓。
- `client/src/execution.js`、`client/src/live-ui.js`：删除队列顶部重复执行器区块、负载条、最近执行行与手工建单入口；刷新/暂停恢复并入筛选工具栏，保留自动化条与阶段计数。
- `client/src/style.js`、`client/src/prototype-css.js`、i18n：toast 收敛为单一高对比 token 规则并改用用户可理解文案；检查按钮保留进行中/完成状态。
- `scripts/render-check.mjs`、`scripts/proto-parity.mjs`：更新并新增上述行为与样式断言。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node --test lib/live/*.test.js`（2121/2121）、`node --test scripts/release.test.mjs`（12/12）、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs`、`node scripts/render-check.mjs`（735 断言通过、0 失败、1 跳过）、`node scripts/isolated-verify.mjs`（独立实例 + 无头 Chrome 通过，0 控制台错误）。

## [1.8.0] — 2026-12-15

### 协同全自动推进闭环（自动启动、自动派单、实例执行与预算结算）

背景：目标要求这版安装后能对真实项目目标自动推进，而不是每步人工点击。上一版只在面板/API 手动触发协调者模型、计划采纳转工单和结论验收；成员工单执行仍走普通 Bot 路由，未强制采用实例岗位/后端/模型，协同 token 预算也未约束执行器。

修改点：`lib/live/coordination.js` 策略新增 `autoStart`、`autoRun`、`autoDispatch`、`autoAcceptConclusion`，并允许显式 `autoAdopt` 含 `initial`（由可信创建策略整体授权初始计划，默认仍关闭）；`lib/live/engine.js` 在 `createCollaboration` 支持自动启动（创建即入队、唤醒并运行协调者模型），计划提出/修订命中策略时自动采用初始计划/普通只读调整，采纳后自动把就绪任务转为真实 Ticket 并按执行器配置派发，任务事件自动唤醒并自动运行协调者模型，工单状态回写计划/成员任务并自动就绪后继、派发后继，结论包自动验收关闭，`goalTick` 与派发完成回调执行 `collaborationTick`（工单状态同步、自动派发、自动唤醒、自动验收）；`dispatchCollaborationTask` 把成员实例信息写入 Ticket `collaboration` 元数据与路由交付类型；`lib/live/executor.js` 对协同 Ticket 使用成员实例冻结的有效执行说明构造虚拟 Bot（岗位 prompt、后端、模型、职责/规范/交付/数据范围进入 worker brief），不再依赖普通 Bot 选择，并在执行前检查协同 token 预算、执行后把 worker usage 记入协同台账；`client/src/coordination.js` 增加自动启动/初始自动采用/自动运行模型/自动派单/自动收口验收策略开关并重建客户端产物；补单测、渲染断言与文档。

验证：`node --test lib/live/*.test.js` 2004/2004（新增全自动策略 3 项与执行器虚拟 Bot/预算 2 项测试，含全自动闭环测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 691 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs`（1863 literal / 1239 shared / 2637 page-local / 677 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、proto parity/coverage/values、check:states、check:routes、check:docs 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（251.3 秒）。

### 协调者模型运行、计划任务工单桥接与采纳恢复

背景：独立端口真实走查与复盘后，协调者仍有几处关键缺口：协调者动作仅由面板/API 驱动，没有真实 worker Run；计划任务只停留在协同台账，不能转成真实 Ticket 并进入执行器；`roles.json` 与 `coordination.json` 跨存储采纳没有事务/恢复，失败或崩溃可能留下半成品；成员交流缺少已解决语义与重试幂等，结论包字段偏少，唤醒预算未记 token 用量。

修改点：新增 `lib/live/coordination-run.js`（协调者 worker 的 brief 组装与结构化输出解析：plan/note/conclusion，支持围栏 JSON 与无效回退）。`lib/live/engine.js` 新增 `coordinator.run`（在唤醒中运行协调者 worker，注入宿主 agents/`runWorker`，记录 Run 与 token 用量、计划提案自动进入待采纳、结论自动提交、失败重新入队 `coordinator.run-failed` 事件；支持注入 worker 测试）、`task.dispatch`（把就绪计划任务通过 `injectTicket` 转为真实 Ticket，写入计划任务与成员实例任务的 `ticketId`，执行器启用且未暂停时自动派发 `autoExecute`，否则返回 `dispatchSkipped` 原因）、`message.resolve`（解决成员提问/冲突并收敛关联待处理事件）；计划采纳增加持久 `adoption` 日志、`beginAdoption` 前置记录与加载时 `recoverCoordinatorAdoptions()` 幂等恢复；计划修订保留既有任务 `ticketId`；任务/实例记录新增 Run 与 token 预算累计。`lib/live/roles.js` 新增 `idempotencyKey` 去重（实例与任务）、`run.record` 动作。`lib/live/coordination.js` 新增 adoption 日志方法与冲突拦截、预算用量记录、成员消息 `seq/status/replyTo/clientId` 幂等与 `resolveMessage`、结论包 `designChoices/impact/verification/nextSteps` 字段、`ticketId` 更新。`client/src/coordination.js` 新增「由模型处理」「转为工单」「查看工单」「标记已解决」按钮与结论包扩展字段；`client/src/i18n.js` 补新错误词条；重建客户端产物；同步测试、渲染断言、文档与 AC 证据。

验证：`node --test lib/live/*.test.js` 1999/1999（含新增 `lib/live/coordination.test.js` 8 项、API 路由扩展与 parser 测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 690 项通过、1 项既有跳过、0 失败（含转为工单/标记已解决/结论扩展字段断言）；`node scripts/check-keys.mjs`（1858 literal / 1238 shared / 2632 page-local / 676 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、proto parity/coverage/values、check:states、check:routes、check:docs 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（251.3 秒）。

### 协同单元与专职协调者功能（计划采纳、受控唤醒、替换交接、成员交流与结论包）

背景：产品设计 §3.3/§4.2/§5.3/§6 要求协同配备专职协调者，由协调者筹备团队与计划、管理依赖、处理受控事件、在不可用时被替换并提交结论包；此前只有岗位定义/实例与内置协调岗，尚无协同实体、计划采纳、事件唤醒、成员直接交流、结论包与协调者替换（AC-ORCH-053/054/057/058 未实现）。

修改点：新增 `lib/live/coordination.js`（`<stateDir>/coordination.json` 原子持久化）：协同单元（同一目标仅一个活跃协同）、计划提案/修订与整份采纳/拒绝/替代、任务 DAG 环与缺失依赖校验、初始/普通/受保护变化标记、事件队列（按 mergeKey 合并并保留来源/次数）、受控唤醒（无待处理事件不唤醒、空闲/单并发/暂停/预算/兜底检查与自动唤醒策略）、成员建议（增援/退出/替换）、成员直接交流（观察/提问/回答/冲突/说明，关联任务，不经过协调者转发）、协调者不可用/替换交接与唤醒任务记录、结论包（未收尾任务拦截、已确认/反证/未决/证据引用与验收收口）。`lib/live/engine.js` 接入 CoordinationStore 与协同/协调者动作：默认内置协调岗创建并激活协调者实例、绑定协同作用域；计划校验岗位/实例作用域、职责隔离（协调岗/协调者不承接同协同执行任务）、新岗位草案随计划发布与重复内容复用、普通只读调整自动采用、采纳时创建/复用成员实例与任务并在采纳前校验移除活跃任务、任务完成/停止自动就绪后继与事件入队、唤醒创建协调者任务、协调者替换前核对在飞任务/运行并生成交接卡；`lib/live/roles.js` 继任实例可延续协同作用域；`index.js` 新增 `engine/collaborations`、`engine/collaboration/:id`、`engine/collaboration/:id/action` 路由；`client/src/coordination.js` 新增成员页「协同」视图（协同列表/详情、协调者卡片与不可用/恢复/替换、协调策略、当前计划与任务状态/依赖、待采纳计划采纳/拒绝、计划编辑器含初始团队预填/修订/新岗位草案、事件列表与唤醒/完成唤醒、成员直接交流、成员建议处理、结论包提交/验收/退回）；`client/src/members.js` 成员页改为实例/岗位库/协同/旧 Bot/会话五个子页签；`client/src/live-model.js`、`client/src/i18n.js`（补 `coordination.*` 与 `roles.coordinator-not-executor` 中英词条）、`client/src/style.js` 同步并重建客户端产物；`docs/pages.md`、`docs/ac-orch-progress.md`、`tsconfig.check.json` 同步，测试见下。

验证：`node --test lib/live/*.test.js` 1995/1995（新增 `lib/live/coordination.test.js` 4 项与 API 路由测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 687 项通过、1 项既有跳过、0 失败（含协同列表/协调者/计划采纳/计划编辑器预填/新岗位草案/唤醒/协调者替换/成员建议/直接交流/结论包断言）；`node scripts/check-keys.mjs`（1844 literal / 1230 shared / 2606 page-local / 668 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、proto parity/coverage/values、check:states、check:routes、check:docs 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（250.2 秒）。

### 岗位定义（版本化）与 Agent 实例实体及成员页界面

背景：产品设计 §2.3–2.5 要求把「岗位定义@版本」与「Agent 实例」从旧 Bot/Run 模型中独立出来；当前成员页只有旧 Bot 与会话，没有不可变岗位版本、草案/停用/移除影响、同岗多实例、实例任务/Run/交接卡与有效执行说明。

修改点：新增 `lib/live/roles.js` 持久化岗位与实例（`<stateDir>/roles.json`，原子写入、坏文件拒绝覆盖）：内置协调/调查/审阅只读岗位；自定义岗位版本不可变、草案/发布/冲突检测、32 个启用上限与草案上限、重复/相似岗位提示、停用/启用/移除影响与 `legacy-bot` 导入；Agent 实例固定岗位版本与作用域、冻结有效执行说明、多家同岗实例、任务/Run 关联、身份时间线、退出与替换交接（含跨岗位改派）。`lib/live/engine.js` 新增实例视图、目标/工单作用域校验与只读 Run 富化；`index.js` 新增 `engine/roles`、`engine/role/:id/*`、`engine/instances`、`engine/instance/:id/*` 路由；`client/src/roles.js` 新增岗位库与实例两套成员界面、编辑/预览/版本/停用影响/新建实例/添加任务/有效执行说明/替换交接交互；`client/src/members.js` 成员页改为实例/岗位库/旧 Bot/会话四个子页签（默认实例）；`client/src/live-model.js` 增动作；`client/src/i18n.js` 补 `roles.*` 错误词条；`client/src/style.js` 新增布局样式；重建客户端产物并补单测/渲染断言与文档。

验证：`node --test lib/live/*.test.js` 1990/1990（含新增 `lib/live/roles.test.js` 13 项与 API 路由测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 677 项通过、1 项既有跳过、0 失败（含岗位库列表/草案/编辑差异预览/版本发布/停用影响确认与实例有效执行说明/任务添加断言）；`node scripts/check-keys.mjs`（1691 literal / 1182 shared / 2389 page-local / 620 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check` 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（243.0 秒）。

### 定时任务不再刷新已完成（已验收）工单的 CI 与状态

背景：`verifyOpenTickets` 只按状态筛选观察中的工单，已验收（`links.acceptance.ok === true`）的工单状态仍可能是 `merged` 或 `deployed`，因此每轮定时任务都会继续调用 `refreshTicketCi` 与 `verifyTicket`，把已完成工单的 `updatedAt` 反复刷新成最新时间。

修改点：`lib/live/engine.js` 的观察工单过滤条件排除已验收工单；已验收工单不再被定时刷新 CI 或重新校验。`lib/live/engine.test.js` 增加回归测试，覆盖已验收的 `merged` / `deployed` 工单不触发 CI 刷新与校验、`updatedAt` 保持不变，未验收的 `merged` 工单仍正常观察。

验证：`node --test lib/live/engine.test.js`（新增断言通过）；其余最低闸门见提交记录。

### 修正协同计划等待状态与事件收口

背景：在独立端口隔离 DSH 实例上用真实浏览器走查「成员 → 协同」全流程时发现：计划任务的 `waiting`（等待前置）状态未纳入任务状态校验与面板选项，依赖未就绪时下拉框会显示为「待安排」；成员建议处理后及协同关闭后，关联的待处理事件仍停留在待处理队列。

修改点：`lib/live/coordination.js` 将 `waiting` 纳入计划任务状态常量；`resolveSuggestion` 把对应 `member.suggestion` 待处理事件标记为已处理；关闭协同（`status.set closed` 与接受结论）时收敛剩余待处理事件；`client/src/coordination.js` 增加「等待前置」中英文案、色调与状态选项；`scripts/render-check.mjs` 补等待状态断言；新增本碎片并同步 `docs/handoff.md` 的真实浏览器走查记录。

验证：`node --test lib/live/coordination.test.js` 4/4（新增建议事件收敛与关闭后待处理事件为 0 断言）；真实隔离随机端口 + ego-browser 走查通过（新建协同 → 起草/提出/采纳计划 → 任务完成自动就绪后继 → 唤醒/完成唤醒 → 替换协调者交接 → 成员直接交流 → 建议接受 → 结论提交/验收关闭，API 回读一致）；`node scripts/render-check.mjs` 687 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs`（1844 literal / 1230 shared / 2606 page-local / 668 Host reason codes）；`node scripts/isolated-verify.mjs` PASS；`node scripts/gates.mjs` 14/14 通过（250.2 秒）。

## [1.7.0] — 2026-12-15

### 目标级自主推进：无人值守跑完自开发工作流闭环

背景：目标级工作流此前在契约确认、候选绑定、逐 AC 证据、合并验收等节点仍停下等人，无法用面板自主完成自开发目标；自举目标在规格合入后也不会接上工作流。

修改点：新增目标级 `autonomy` 显式开关与启动预检（仓库/工作流/规格/执行器/推送/合并/Bot/闸门/GitHub 凭据），阻断项拒绝启动与开启（`openGoal`、`goal.autonomy`、`goalDraft` 返回 `preflight`）；工作流控制器在自主目标上自动落审计的契约范围确认（`confirmWorkflowScope`，不伪造 target、规格漂移即停）、实施冻结候选后自动 `bindWorkflowCandidate`（不升修订）、复核与闸门通过后为非人工 AC 写 judge 验证记录（证据指向落盘摘要，人工 AC 仍停等人）；`pr-ready` 自动合并在目标显式暂停自主推进时不再执行；`spec.draft` 在自主自举目标开目标时自动创建并派发，规格合入解析后同一目标自动挂接工作流；新增 `goal.autonomy` 与 `goal.resume` 动作；驾驶舱新增自主推进条（节点进度、当前/等待节点、暂停/恢复）、新建目标确认卡的自主推进开关与预检清单、停驶页「恢复目标」；新增 Host 错误/活动代码的中英文词条与样式，重建 `client/index.js` 与 source map。

验证：`node --test lib/live/*.test.js` 1976/1976；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 668 项通过、1 项既有跳过、0 失败（含新建目标自主推进开关/预检、工作流自主推进条与暂停动作断言）；`node scripts/check-keys.mjs`（1545 literal / 1156 shared / 2219 page-local / 594 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check` 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14（239.1 秒）。`lib/live/autonomy.test.js` 9 项覆盖自动契约确认、候选绑定、AC judge 证据可读性、自举接工作流、预检阻断与开启、自动起草与恢复。

### 目标活动台账双语 twin（群内动态按当前语言渲染）

背景：目标工作区的群内动态直接显示 Host 写入的中文活动文本，英文界面仍出现「目标已创建」「工单已关联」等中文；UI-04 要求程序生成的 Host 句子跟随界面语言且未知 code 回退原文。

修改点：
- `lib/live/goals.js`：`addActivity` 接受并持久化 `textI18n`（仅 `{code, values?}` 对象，非法值丢弃但保留原文）；打开/排队/手动开始/停止（默认备注才有 twin，自定义备注保留原文）/规格就绪与合入/规格变化/解阻/限额/关联工单/验收/完成/自动开始等直接写入活动都带稳定 code；`project()` 的 `activity` 投影透出 `textI18n`。
- `lib/live/engine.js`：`spec.ask`/`spec.nudge` 节流与已发记录、起草工单、请求停止子工单、群内「收到」确认写入 `textI18n`。
- `client/src/cockpit.js` + `client/src/i18n.js`：`ActivityBlock` 用 `codedText` 渲染，新增 26 条 `goals.activity.*` 中英词条；重建 `client/index.js` 与 source map。
- `lib/live/goals-i18n.test.js` 与 `scripts/render-check.mjs` 增加活动持久化、非法 twin 丢弃、默认/自定义停止备注、中英与未知 code 回退断言；`docs/pages.md`、`docs/plans/ui/implementation.md` 同步。

验证：
- `node --test lib/live/*.test.js`：1955/1955 通过（含 `goals-i18n.test.js` 12 项）；`node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/render-check.mjs`：657 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs` 通过（1528 literal / 1142 shared / 2179 page-local / 580 Host reason codes；662 静态 twin 出现、2 dynamic code 边界、0 dynamic values）。
- `node scripts/gates.mjs`：14/14 通过（236.3 秒）；隔离英文实例真实浏览器核实新写入的活动条目显示英文，历史无 twin 与人工纠偏原文回退显示中文。

### 目标投影的下一步与需要你原因双语化（稳定 code twin）

背景：驾驶舱的目标下一步与「需要你」原因只由 Host 下发中文字符串，英文界面在任务详情、目标表紧凑态与人工 AC 空态仍显示中文；UI-04 要求 Host 生成的句子跟随当前界面语言且不按中文猜译。

修改点：
- `lib/live/goals.js`：`project()` 在保留 `nextAction` / `needsHumanReason` 中文原文的同时新增 `nextActionI18n` / `needsHumanReasonI18n`（`{code, values}`），覆盖完成/收口、停止、排队、仓库缺失、工作流等待节点（按 `taskRole` 细分）、规格缺失/解析失败/自举、限额、AC 范围缺失、规格漂移、人工 AC 待确认、等部署、无工单、AC 未知、等验收与默认轮次；values 只含数据；`needsHuman` / `needsHumanKind` 口径不变。
- `client/src/i18n.js`：`reason` 组新增 51 条 `goals.next.*` / `goals.reason.*` 中英词条（占位符与 Host values 键一致）。
- `client/src/cockpit.js`：`needsReasonText` / `nextActionText` 使用 `codedText` 消费 twin；覆盖目标表紧凑态下一步、目标工作区下一步/横幅/停止说明、人工 AC 空态与通用待办项；未知 code 或无 twin 回退 Host 原文；重建 `client/index.js` 与 source map。
- `lib/live/goals-i18n.test.js` 与 `scripts/render-check.mjs` 新增原文/twin 并存、英文切换与未知 code 回退断言；`docs/pages.md`、`docs/plans/ui/implementation.md` 同步。

验证：
- `node --test lib/live/*.test.js`：1953/1953 通过（含新增 `goals-i18n.test.js` 10 项）；`node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/render-check.mjs`：657 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs` 通过（1528 literal / 1116 shared / 2179 page-local / 554 Host reason codes；636 静态 twin 出现、2 dynamic code 边界、0 dynamic values）。
- `node scripts/gates.mjs`：14/14 通过（236.2 秒）；隔离实例真实浏览器核实英文目标工作区下一步与横幅无中文残留。

### 驾驶舱「需要你」工作台：目标与工单待办按目标分项展示并直达处理位置

背景：产品设计 §4.1.1/§4.4/§4.5 与 UI 规格 P1 要求「需要你」优先展示具体事项、所属目标、阻塞范围与可做动作；原先驾驶舱只有目标级筛选，工单 blocking 待办只藏在顶栏计数里。

修改点：
- `lib/live/goals.js`：`project()` 新增只读 `attention` 数组，按稳定 id 展开 `needsHumanKind` 已决定的人工 AC、等待人的工作流节点、验证台账读问题、规格缺口/漂移、仓库缺失、限额、停止与未知原因兜底；工作流节点投影补 `updatedAt`；`needsHuman`/`needsHumanKind` 算法不变。
- `lib/live/engine.js`：`deriveInboxItems` 为带 `goalId` 的工单在 `refs` 里透出 `goalId`，供驾驶舱按目标归组。
- `client/src/cockpit.js` + `style.js`：目标表上方新增「需要你处理」待办板，按目标分组展示阻塞范围、候选/修订、AC/工单与等待时间；点击 AC/节点类待办进入目标工作区并聚焦对应行，点击工单类待办打开工单抽屉；`inbox` 读取失败给出提示与重试；旧 Host 无 `attention` 时用 `needsHumanKind` 回退；中英字典与 390px 响应式样式同步；重建 `client/index.js` 与 source map。
- `docs/pages.md`、`docs/plans/ui/implementation.md` 同步页面说明与 UI 实施记录；`lib/live/goals-attention.test.js`、`lib/live/api.test.js` 与 `scripts/render-check.mjs` 新增对应断言。

验证：
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（1528 literal / 2179 page-local / 503 Host reason codes）、`npm run types`、`npm run check:js` 通过。
- `node --test lib/live/*.test.js`：1943/1943 通过（含新增 `goals-attention.test.js` 5 项与 inbox goalId 用例）；`node --test scripts/release.test.mjs` 12/12 通过。
- `node scripts/render-check.mjs`：654 项通过、1 项既有跳过、0 失败（含待办板分组/点击聚焦/旧 Host 回退/英文标签断言）。

### 设置保存前生效预览（UI-05）

背景：产品设计 §4.7 要求设置保存前预览影响的既有对象与生效范围；此前只有高风险开关确认清单与仓库编辑 diff，普通改动直接写入，操作者看不到保存会影响哪些在跑工单、排队任务与目标。

修改点：
- `client/src/settings.js`：新增可导出的纯函数 `settingsImpactOf(group, draft, { data, goals })`，根据 draft 映射后的 patch 与当前 `engine/status` / `engine/goals` 读模型生成影响行：引擎开关、暂停派发/接单、执行器/自动执行/推送/合并、轮询间隔、监听群/发送者规则、Worker 后端路由、评估模型与通知设置，并列出当前在跑/排队/等待人工工单数与进行中/排队目标数；无变化返回空。页内通过 `useLiveResource('engine/goals')` 读取目标统计（旧 Host 缺失时退化为工单负载与通用说明）。
- 设置保存区：dirty 状态显示「生效预览」面板（标题、说明、影响列表）；高风险确认块在变更清单后同时展示影响列表；文案进入中英字典（新增 22 个页面词条）。
- `client/src/style.js`：新增 `.sa-impact` / `.sa-impact-list` 样式，沿用 0.5px 描边、4/8 间距与 tokens；重建 `client/index.js` 与 source map。
- `scripts/render-check.mjs`：新增 `settingsImpactOf` 纯函数用例（执行开关/暂停、Worker、通知、空 draft）及 dirty 设置页/高风险确认中的生效预览 DOM 断言。

边界：当前配置模型只有来源、通知、评估、运行、Worker、写权限与仓库；没有预算上限/试点/岗位实例字段，因此未生成这些维度的预览。既有目标契约与历史记录不被预览宣称改写。

验证：
- `node scripts/render-check.mjs`：663 项通过、1 项既有跳过、0 失败。
- `node scripts/check-keys.mjs` 通过（1530 literal / 1142 shared / 2201 page-local / 580 Host reason codes）。
- `node scripts/gates.mjs`：14/14 通过（236.2 秒）；隔离浏览器实测切换自动执行后显示生效预览（当前负载、现有目标与影响说明）。

### 修复目标自举与执行闭环在真实工单中暴露的问题

背景：执行 G-000021 的起草工单时发现：目标「自动推进」仍要在建起草工单、放行闸门、修复 CI、合并、核对与验收处人工逐一点击；规格起草只修了表头，多段 AC 编号不被默认规则识别；探测读本地工作树而非 `origin/<baseBranch>`，本地停在功能分支时误判已合并的规格；`spec.draft` 复用未排除 `deploy-pending`；交付型目标的验收判定在规格仍 parse-error、AC 为 0 时也会把目标置为完成并误报「范围内 AC 都有通过证据」；起草工单正文只列前 3 条缺口导致数据行缺列与编号问题未被修复。

修改点：
- `lib/live/specs.js`：默认 AC 编号规则接受多段编号（`AC-AGENT-DEL-001`、`AC-AR-RCPT-002-001`），并导出规则文本供起草正文引用；数据行不是六列时按实际列数报错；`probeSpecRepo` 优先读取集成分支 `origin/<baseBranch>`（再本地分支 ref，最后回退工作树）的已提交规格树，按 ref sha 缓存结果。
- `lib/live/engine.js`：`spec.draft` 工单正文列出全部探测缺口、编号规则与数据行六列要求；复用判断把 `deploy-pending`/`deploy-failed` 视为起草已完成；`autoRun` 打开且未暂停派发时自动派发新建或复用的排队起草工单。新增 `autoAdvanceGoalTickets`（随 15 秒调度，仅 `executor.autoRun` 下的活跃目标工单）：自动放行失败闸门（需 `allowPush`，超时不放行，每单最多 2 次）、CI 失败追加失败项修订并重跑 worker（需 `allowPush`，同 head 最多 2 次、每单累计 4 次）、解除自动核对预算停放后重新核对 CI/UAT/MR（60 秒节流）、交付后自动验收；每步记录在工单 `autoAdvance`。
- `lib/live/goals.js`：目标处于规格自举阶段或当前规格解析失败时不再被规格起草工单的合并/部署判定完成（不写 deploy/verdict 活动）；交付型判定完成时写入独立的 `goals.activity.verdict-delivery` 文案与 `goals.next.done-delivery` 下一步文案，不再声称范围内 AC 都有通过证据。
- `client/src/cockpit.js`、`client/src/i18n.js`：自举卡第一步显示起草工单链接，点击直达工单抽屉；补充 `goals.activity.verdict-delivery` 中英词条；重建 `client/index.js` 与 source map。
- 测试与文档：`specs.test.js`、`engine-goals.test.js`、`goals.test.js`、`render-check.mjs` 增补对应断言；`docs/pages.md`、`docs/reference/goal-contract.md`、`docs/self-development.md` 同步规格探测、自动推进与完成判定说明。

验证：
- `node --test lib/live/*.test.js`：1967/1967 通过；`node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/check-keys.mjs` 通过（1530 literal / 1144 shared / 2201 page-local / 582 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check` 通过。
- `node scripts/render-check.mjs`：665 项通过、1 项既有跳过、0 失败（含自举卡起草工单入口断言）；`node scripts/gates.mjs`：14/14 通过（237.6 秒）。

## [1.6.3] — 2026-12-15

### 驾驶舱目标工作区布局与完成态交互打磨

背景：驾驶舱进入目标工作区后，整页滚动导致列表与详情各自出现滚动条和横向溢出，底部输入区被挤成原型的左右分栏而留出大片空白；目标列表只按 Host 返回顺序展示，已停止/已完成目标标题栏仍挂着复用的主操作，关闭按钮与「全部目标」返回重复。

修改点：
- `client/src/cockpit.js`：目标表按 `createdAt` 倒序（缺失时退回最近活动，兼容秒/毫秒与 ISO），并补上完成态说明与复用入口；复用按钮从标题栏移到已停止/已完成状态区；移除标题栏重复关闭按钮；工作区返回导航移出详情滚动区。
- `client/src/shell.js` / `client/src/style.js`：工作区让共享滚动器交给左侧列表与右侧详情各自滚动，工作区填满可视高度、无横向溢出；窄宽度下目标列表单列筛选与滚动。
- `lib/live/goals.js`：目标投影透出 `createdAt`。
- 重新构建 `client/index.js` 与 source map。
- `scripts/render-check.mjs`：补充创建时间排序、工作区独立滚动/无横向溢出、已停止与已完成复用入口、标题栏关闭按钮移除等断言。

验证：
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js` 全通过。
- `node --test lib/live/*.test.js`：1937/1937 通过。
- `node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/render-check.mjs`：649 项通过，1 项跳过（既有 UAT 仓库卡片场景），0 失败。
- 独立实例浏览器实测：1280/1024/900/700 宽度工作区无横向滚动，列表与详情各自纵向滚动；目标按创建时间倒序，已停止/已完成目标仅在状态区提供复用。

### 流水线程、Bot 列表/详情、Worker 设置与待验收工单的布局收敛

背景：原型的全局 `.sa-proto .sa-field` / `.sa-proto .kv` 规则覆盖了 Live 组件：线程详情的事实条被拉成多行巨高行，Bot 列表的名称、ID 与在线状态挤在一起，Bot 详情与 Worker 设置的字段互相重叠。待验收工单还在页头、交接卡和未决列表里重复放了 4 个指向验收区的入口。

修改点：
- `client/src/style.js`：以更高优先级恢复 `.sa-field` 的纵向表单布局与 `.sa-kv-inline` 的横向事实条；Bot 列表名称与在线状态同行、ID 独占一行；Bot 详情不换行挤压、编辑器下拉铺满列宽；Worker 每个后端改为独立卡片，模型选择与 CLI 路径落在开关下方。
- `client/src/settings.js`：Bot 列表行拆出 `.sa-bot-row-head` / `.sa-bot-row-id`；Worker 后端卡改用 `.sa-worker-backend` / `.sa-worker-meta` 结构，移除内联样式。
- `client/src/ticket-detail.js`：待验收只在页头保留一个「去验收」动作；移除交接卡的「查看验收证据」「去处理」跳转，未决列表中的「待你验收」改为纯文本。
- 重新构建 `client/index.js` 与 source map；`scripts/render-check.mjs` 更新验收跳转断言，并补充 Worker 卡片与 Bot 行结构断言。

验证：
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js` 全通过。
- `node --test lib/live/*.test.js`：1937/1937 通过；`node --test scripts/release.test.mjs`：12/12 通过；`node scripts/check-docs.mjs` 通过。
- `node scripts/render-check.mjs`：648 项通过、0 失败、1 项既有跳过。
- 独立实例浏览器实测：流水→触发详情事实条收为两行且无空白；成员→Bot 列表无重叠、详情字段紧凑、编辑器下拉满宽；设置→Worker 后端卡片无重叠；待验收工单仅页头一个「去验收」按钮。

## [1.6.2] — 2026-12-15

### 补全原因与摘要文案的中英双语 code 及回退渲染

背景：工作流节点原因/摘要、执行器交付与闸门持有文案、投递阻断错误只带中文字符串，英文界面仍显示中文，且部分持久化写入点会丢失新增的双语字段。

修改点：为 `lib/live/workflow-run.js`、`lib/live/ci.js`、`lib/live/executor.js`、`lib/live/engine.js` 的持久化/展示文案补充成对 `reasonI18n`/`summaryI18n`/`textI18n`/`errorI18n`（稳定 code 与仅含数据的 `values`，无中文兜底字面量）；`failRun` 支持带 `i18n` 的普通 `Error`，`publishHeld` 前置/候选分支与 `executor.candidate-inconsistent` 落地；`operations.summarizeRun` 与 `workflow-store` 保留双语字段；`client/src` 通过 `codedText` 消费双语字段，未知 code/旧数据回退原文且空文案不渲染；`scripts/check-keys.mjs` 校验 Host code 词典覆盖。

验证：`node --test lib/store.test.js lib/live/*.test.js` 1858/1858 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（158 Host reason codes）、`npm run types`、`npm run check:js`、`node scripts/check-docs.mjs` 通过；`node scripts/render-check.mjs` 退出 0（含中英文切换、未知 code 回退、无 code 兼容与空文案断言）。

### 面板内确认式豁免未上报用量

背景：`workflow.waive-usage` 动作与台账已存在，但 Host 目标投影只给出全部预留，客户端也没有待豁免提示与确认式入口，操作者无法在面板内完成 UC-UI-USAGE-WAIVE-01/02/03。

修改点：`lib/live/workflow-store.js` 的预算投影新增只读 `waivableReservations`（按豁免动作同一口径筛选未上报、未豁免的 `consumed`/`unknown` 预留，输出 id/节点/阶段/状态/tokens 等快照）；`client/src/cockpit.js` 在目标工作区验证台账的保守冻结提示附近列出待豁免预留，点击打开确认弹窗——展示契约修订/候选与所选预留、必填原因（trim 非空、≤500 字）、调用 `workflow.waive-usage` 并携带 `reservationId/reason/expectedRevision/expectedTarget/requestId`（不传 actor），取消不发请求，成功展示服务端回执并刷新，失败保留输入与同一 requestId 供重试；旧 Host 缺字段时不渲染且不破坏既有分支。中英文案进入共享文案表，`scripts/render-check.mjs` 补齐对应断言并同步构建 `client/index.js`，`docs/pages.md` 补充说明。

验证：`node --test lib/live/*.test.js` Host 1900/1900 通过，`node --test scripts/release.test.mjs` 12/12 通过，`node scripts/render-check.mjs` 615 项通过（1 跳过），`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（1481 literal / 736 shared / 2109 page-local / 158 reason codes）、`npm run check:js` 均通过。

### 后端冒烟版本探测可注入化（稳定 host-tests 闸门）

背景：`host-tests` 闸门中 `lib/live/backend-smoke.test.js` 的版本证据用例通过临时 `/bin/sh` 脚本执行真实 `<cli> --version`（`cliVersionOf` 固定 3000ms 超时），并行 Node 测试负载下偶发超时，导致 `node --test lib/store.test.js lib/live/*.test.js` 失败、工单停在 `gate-blocked`（G-000012 实际出现两次）。

修改点：`lib/live/backend-smoke.js` 为 `runBackendSmoke` 增加同步 `probeVersion` 测试缝（沿用 `cliVersionOf` 返回形状），省略时仍走 `cliVersionOf(command, { cache: false })` 真实探测；传入时只调用注入探测、不回退真实探测，注入抛错、非函数值或返回缺字段/非法形状统一归一化为既有「不可读版本」语义（继续冒烟、不伪造版本、不崩溃），`missing: true` 仍优先提前返回 `CLI 不在` 且不启动冒烟/不落账。`lib/live/backend-smoke.test.js` 将版本证据用例改为不存在命令路径 + 注入 `{ version: '2.1.329' }`，不再创建临时脚本或触发真实 `--version` 子进程；保留其余既有用例与断言，并新增注入缺失（含 executable 回退）、抛错、缺字段/非法形状与非函数注入的边界断言。生产调用点 `lib/live/engine.js` 与 `lib/live/backend-capability.js` 不变。

验证：`node --test lib/live/backend-smoke.test.js` 9/9 通过；`node --test lib/store.test.js lib/live/*.test.js` 1907/1907 通过；`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs`、`node scripts/check-keys.mjs`（1499 literal keys）、`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run types`、`npm run check:js`、`npm run check:docs` 均通过。

### 工作流用量未知保守冻结支持可审计人工豁免

背景：`lib/live/workflow-store.js` 对未上报 usage 的已消费/未知预留保守冻结 token 预算，此前只能人工修改 `state.json` 才能继续派单。现新增可审计的 `workflow.waive-usage` 目标动作，由操作者显式豁免指定未上报预留，保留未上报事实，不伪造 0 用量。

修改点：`lib/live/workflow-store.js` 为预留增加可选 `usageWaiver` 留痕（决策记录 id、操作者、时间、原因），新增 `waiveAttemptUsage` 与 `usageSnapshotOf`，同 decisionRef 幂等、不同 decisionRef 冲突、快照变化拒绝，清理持久化 `budget.accountingHolds` 中该 id 而拒绝进程内未落账 hold，并在全部未知用量消除后恢复因 token 预算等待的工作流状态；`tokenBudgetOf` 仅排除已豁免预留，原 `state`/`tokens`/`usageReported` 与预算计数不变，`workflowStructureProblem` 校验可选 `usageWaiver`。`lib/live/goals.js` 新增 `waiveWorkflowUsage`：校验 400/404/409，拒绝不改台账；通过服务端 actor 追加不可变 `decision:'usage-waiver'` 决定记录与预留快照，相同 requestId 内容冲突 409、已应用则重放返回同一记录 id 与 `replayed:true`，记录已写台账未应用时收敛，返回包含 record/receipt/reservation/budget/workflow 的回执。`lib/live/engine.js` 的 `goalAction` 分发 `workflow.waive-usage`，检查活跃工作流目标并注入 `this.goalActor()`，忽略请求体 actor。补 `lib/live/workflow-store.test.js`、`lib/live/goals.test.js`、`lib/live/workflow-run.test.js`、`lib/live/engine-goals.test.js` 覆盖 AC-WF-USAGE-WAIVE-01/02/03、非法输入、幂等重放、多操作者留痕、持久化重载与 AC-033 保守冻结回归。

验证：`node --test lib/store.test.js lib/live/*.test.js`（1871/1871）；`node --test scripts/release.test.mjs`（12/12）；`node --test lib/store.test.js lib/live/workflow-store.test.js lib/live/goals.test.js lib/live/engine-goals.test.js lib/live/workflow-run.test.js`（373/373）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`（600/600）均通过。

### 单条 AC 请求补证（ac.request-evidence 与确认式入口）

背景：可人工确认的 AC 在证据不足时只能直接给通过/未达成，无法只追加一条可审计的补证请求；补证请求需要独立于判定，不能写入验证记录或改变 AC 结论与验收结果。

修改点：Host 新增 `ac.request-evidence` 动作（`lib/live/engine.js`、`lib/live/goals.js`）与 `evidence-request` 台账类型（`lib/live/workflow-store.js`），校验基础形状、目标/契约与完成态、契约修订/被测版本、AC 存在与 requestId 幂等/冲突，失败分支不改台账；记录只追加不可变项（服务端注入操作者），不进入判定。`refreshWorkflow()` 与只读校验快照投影每条 `workflow.acs[].evidenceRequest`，只暴露与当前有效契约（修订、规格摘要、被测版本）一致的最近一次请求，契约变化后旧请求失效但仍留在台账。客户端（`client/src/cockpit.js`、`client/src/style.js`）在可人工确认 AC 行提供确认式「请求补证」入口：必填说明（≤1000 字）、展示契约修订与被测版本、取消不发请求、失败保留输入与 requestId、成功展示回执并刷新、双语覆盖；工作流 AC 行展示最近补证请求摘要。同步 `docs/pages.md`、`scripts/render-check.mjs`、Host 单测与 `client/index.js` 构建产物。

验证：`node --test lib/live/*.test.js` 1904/1904 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 退出码 0（0 失败，1 条原有 skip）；`node scripts/check-keys.mjs` 通过（1499 literal keys）；`node --check index.js`、`node scripts/build-client.mjs --check`、`npm run types`、`npm run check:js` 均通过。

### 扩展 i18n 词条覆盖守护到 Host 全部程序 twin code

背景：`scripts/check-keys.mjs` 原先只盘点 7 个 Host 文件的旧前缀正则与 `index.js` 的 `routes.*`，共 430 个 `reason.*` code；`status.*`、`verification.*`、`ledger.*` 以及多段点分 code 未纳入，词条缺失、中英占位符不一致、Host `values` 键错配或 `i18n.js` 源码重复 key 都可能漏过闸门。

修改点：
- `scripts/check-keys.mjs` 拆出可导出纯函数（`extractHostI18nCodes`、`checkReasonCoverage`、`findDuplicateDictionaryKeys`、`checkClientKeyCoverage`、`runChecks`），仅在直接执行时运行 CLI；用 TypeScript AST 从 `lib/live/*.js`（排除测试）与 `index.js` 的对象 `code:` 字段、三元/数组/helper 返回及 `routeI18n('family.*')` 参数提取全部稳定点分 code（不限定前缀），排除配置键、动作名、文件名、注释、比较表达式、裸错误码等非 code 上下文；动态拼接与动态 `values` 记为静态边界而非覆盖。
- 校验每个 Host code 在 `client/src/i18n.js` 的 `reason.<code>` 中英词条齐全、中英占位符集合一致、静态 Host `values` 键与词条占位符一致，并在源码 `TEXT` 对象字面量层检测重复 key；既有字面 key、PAGE_TEXT、动态家族、phase 漂移、zh/en 差异检查与统计保持不变。
- 输出保留原有统计并新增 Host code 家族覆盖统计与静态边界数量，缺失词条指明 code 与缺失语言，非零退出并聚合全部失败。
- 新增 `lib/live/check-keys.test.js` fixture 回归测试；更新脚本注释、`docs/self-development.md` 与 `CONTRIBUTING.md` 的闸门说明。

覆盖结果：Host 稳定 code 由 430 增至 503（覆盖 8 个家族：engine 45、executor 49、goals 139、ledger 1、routes 54、status 58、verification 14、workflow 143；585 处静态 twin 出现，2 处动态 code 边界为 helper/透传引用，其字面变体已在返回点静态枚举，0 处动态 values 边界）。既有统计：1500 literal keys / 1065 shared / 2128 page-local。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过（32 modules，1,239,686 bytes）；`node scripts/check-keys.mjs` 通过（1500 literal / 1065 shared / 2128 page-local / 503 Host reason codes，静态边界 2 dynamic code / 0 dynamic values）；`npm run types`、`npm run check:js` 通过；`node --test lib/store.test.js lib/live/*.test.js` 1937 pass / 0 fail（含新增 `lib/live/check-keys.test.js` 8 项）；`node --test scripts/release.test.mjs` 12 pass / 0 fail；`node scripts/render-check.mjs` 641 checks / 0 failed / 1 skipped；`node scripts/check-docs.mjs` 通过（8 labels，30 pending fragments）。未升 `package.json` 版本，未改 `CHANGELOG.md`。

### 后端冒烟测试运行用例全部注入版本探测（零真实 --version 子进程）

背景：G-000013 为 `runBackendSmoke` 增加了 `probeVersion` 测试缝并改了版本证据用例，但 `lib/live/backend-smoke.test.js` 中非零退出、无声超时、不可达后端 3 个运行用例仍通过 `fakeCli` 创建并执行临时 `#!/bin/sh` 脚本，触发真实 `<cli> --version` 探测（`spawnSync` 固定 3000ms 超时），并行负载下偶发超时，且「silent CLI」用例的 `Date.now() - startedAt < 2000` 时间断言容易受探测耗时影响。

修改点：`lib/live/backend-smoke.test.js` 删除 `fakeCli` 临时脚本辅助及仅其使用的 `chmodSync`、`writeFileSync` 导入；非零退出、无声超时、不可达后端 3 个运行用例改为指向不存在的命令路径并注入确定性 `probeVersion: () => ({ missing: false, version: '2.1.329' })`，不再创建/执行临时脚本或触发真实 `--version` 子进程；既有断言全部保留（含 `Date.now() - startedAt < 2000` 与 `SMOKE_TIMEOUT_MS === 60000`）。默认缺失用例继续省略 `probeVersion` 且指向不存在可执行路径，走真实 `cliVersionOf` 的 ENOENT 路径，并将 `spawnImpl` 改为计数抛错实现、新增 `spawned === 0` 断言；注入 `{ missing: true }` 的两条缺失断言保持不变。生产代码 `lib/live/backend-smoke.js`、`backend-capability.js` 与 `engine.js` 未改。

验证：`node --test lib/live/backend-smoke.test.js` 9/9 通过；`node --test lib/store.test.js lib/live/*.test.js` 1907/1907 通过；`npm run check:js`、`node scripts/render-check.mjs`、`node scripts/check-keys.mjs`（1499 literal keys）、`node --check index.js`、`node scripts/build-client.mjs --check` 均通过。

### 工作流派单继承目标仓库并按所选仓库取分支元数据

背景：目标仓库字段保存在 `goal.repo`，但工作流派单只传了旧字段 `goal.repoId`，当 `repoId` 为空时会回退到默认仓库或第一个仓库，绕过目标显式选择的仓库；同时 `buildRecords` 把工单的 `baseBranch` / `targetBranch` 写成顶层旧配置，而不是所选仓库配置。

修改点：`lib/live/workflow-run.js` 派单改为 `repoId: goal.repo ?? goal.repoId`（`goal.repo` 优先，缺失才读旧字段，显式未知或停用仓库仍由 `injectTicket` 拒绝且不落到其他仓库）；`lib/live/eval.js` 的 `buildRecords` 通过 `repoOf(config, candidate.repoId)` 取所选仓库的 `baseBranch` 与 `gitlab.targetBranch`，缺失 `repoId` 的旧入口沿用默认仓库配置；补齐工作流派单与工单构建测试。

验证：`node --test lib/live/workflow-run.test.js lib/live/eval.test.js`（101/101）；`node --test lib/store.test.js lib/live/*.test.js`（1862/1862）；另有 `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs` 闸门结果见交付报告。

### DSH 进程内 worker 聚合 assistant/message 用量并上报

背景：`lib/live/worker.js` 的 `assistant/message` 监听器只取文本、工具与结束原因，不读取 `event.data.usage`，DSH worker 完成后结果没有 `usage`，执行器按未上报用量结算并触发 token 保守冻结，需要人工豁免后才能继续消耗预算。

修改点：`lib/live/worker.js` 在 worker 会话作用域内累计全部 `assistant/message` 的合法 `event.data.usage`（含空内容事件），仅接受 `inputTokens`/`outputTokens` 为安全非负整数且累加不溢出的步骤，归一化为 `{ input_tokens, output_tokens, total_tokens, 可选 cached_input_tokens }`，缓存读仅在合法时附带且不计入 total；缺失或非法用量保持无 `usage` 键，超时、错误/停止、正常完成三条返回路径均按需附带。`lib/live/executor.js` 在写入 `run.usage` 与 `run.repairs[].usage` 前用 `usageTokensOf(usage) !== undefined` 守卫，沿用既有 `settleWorkflowAttempt`/`usageTokensOf` 结算口径。`lib/live/worker.test.js` 与 `lib/live/executor.test.js` 补 AC-WF-DSH-USAGE-01/02/03 断言（多事件求和、缓存不计费、空内容事件、作用域外忽略、非法字段与溢出忽略、三条返回路径、DSH 结算、保守冻结/豁免与修复轮记录）。

验证：定向单测 `node --test lib/live/worker.test.js lib/live/executor.test.js` 262/262；全量 Host 测试 `node --test lib/store.test.js lib/live/*.test.js` 1898/1898；`node --test scripts/release.test.mjs` 12/12；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`（SKIPPED 1）与 `node scripts/isolated-verify.mjs`（PASS）均通过。

### 补齐交付与投递程序原因双语化（executor / engine 双语 twin + 客户端消费）

背景：`workflow-run.js` 等模块已按「中文原文 + 稳定 code」双发，但 `lib/live/executor.js` 的交付持有/闸门/合并推送失败原因与 `lib/live/engine.js` 的投递/执行错误仍只有中文，英文界面只能回退中文显示，且动作错误在路由层丢失 `i18n` twin。

修改点：
- `lib/live/executor.js` / `lib/live/engine.js`：在原有中文字段逐字不变的前提下，为程序生成原因附带 `<field>I18n = { code, values? }` twin（`errorI18n` / `reasonI18n` / `textI18n` / `invalidI18n` / `cleanupFailedI18n`）；原有 16 个既有 twin（11 个 executor、5 个 engine.delivery-*）一字未改、未重复添加。
- `lib/live/goals.js`：`goalError(status, message, i18n)` 支持可选 twin，附加 `error.i18n` 而不改原文。
- `index.js`：路由错误响应透传 `errorI18n` / `invalidI18n` / `cleanupFailedI18n`（保留原 `error` / `invalid` 文本）。
- `client/src/api.js` 与 `client/src/i18n.js`：`ApiError` 通过 `codedText` 消费服务端错误 twin；补全 78 个新 `reason.*` 中英词条（38 个 `executor.*` + 40 个 `engine.*`），未知 code 回退 Host 原文；重建 `client/index.js`（及 source map）。
- 测试与渲染回归：`lib/live/i18n-delivery-reasons.test.js` 覆盖真实运行时原文与 twin 并存（闸门重试、合并修复前置、bot 文件损坏的 run.error/report.text、回答校验、返工恢复、验收拒绝、追加要求/停止拒绝、未知仓库抛出错误）；`scripts/render-check.mjs` 补三类原因英文渲染断言与未知 code 回退断言。

覆盖 code 清单（共 78 个，均为新增，无重复）：
- executor（38）：executor.answer-empty, executor.answer-wrong-status, executor.bot-backend-disabled, executor.bot-file-corrupt, executor.bot-file-invalid, executor.bot-file-version-unsupported, executor.budget-exhausted-publish, executor.budget-exhausted-repair, executor.budget-exhausted-worker, executor.budget-reservation-missing, executor.candidate-drift-unknown, executor.candidate-no-base, executor.checkpoint-resume, executor.engine-stopped, executor.gate-retry-no-worktree, executor.lifecycle-replaced, executor.merge-repair-no-conflict, executor.no-usable-bot, executor.repair-worker-exit-unconfirmed, executor.resume-backend-changed, executor.resume-gate-release, executor.resume-gate-retry, executor.review-candidate-missing, executor.review-scene-changed, executor.rework-base-restore-failed, executor.rework-no-candidate, executor.rework-no-worktree, executor.rework-unknown-ticket, executor.run-changed, executor.run-exit-unverified-publish, executor.run-exit-unverified-resume, executor.run-exit-unverified-start, executor.run-started, executor.stop-confirmed, executor.ticket-busy, executor.validation-scene-failed, executor.waiting-answer, executor.worker-exit-unconfirmed
- engine（40）：engine.accept-needs-deployed, engine.accept-needs-merge, engine.backend-unknown, engine.cleanup-branch-failed, engine.cleanup-failed, engine.cleanup-remove-branch-failed, engine.cleanup-remove-worktree-failed, engine.cleanup-worktree-failed, engine.dismiss-wrong-status, engine.goal-action-unknown, engine.goal-done, engine.goal-draft-unknown, engine.goal-not-workflow, engine.goal-not-workflow-short, engine.goal-notify-sent-after-error, engine.goal-queued, engine.goal-repo-missing, engine.goal-spec-changed, engine.goal-stopped, engine.goal-unknown, engine.inbox-blocking, engine.live-config-missing, engine.octo-token-missing, engine.repo-unknown, engine.revision-accepted, engine.revision-awaiting-answer, engine.revision-empty, engine.revision-ended, engine.revision-too-long, engine.revision-while-working, engine.signal-accept-config-unavailable, engine.signal-accept-is-command, engine.signal-accept-repo-disabled, engine.signal-label-invalid, engine.signal-replay-config-unavailable, engine.signal-replay-failed, engine.signal-replay-repo-disabled, engine.signal-replay-status, engine.stop-awaiting-answer, engine.stop-no-execution

未覆盖自由文本 / 程序原因家族（明确不在本切片编码范围）：
1. `lib/live/goals.js` 其余 `goalError` 与直接 `new Error` 中文程序原因（目标 CRUD、轮次/阶段推进、预算与验证提示等；本次只给 `goalError` 增加可选 `i18n` 透传，未逐点补 twin）。
2. `lib/live/engine.js` 的状态/自检/投影说明字段：`ticket` 状态详情、配置检查详情、`lastStatus`、readiness 原因、列表过滤原因、自检摘要等非动作错误文本。
3. `index.js` 路由层内联错误响应（缺字段、未知动作、导入/导出/设置校验等直接返回的中文文本），未附带 twin。
4. 活动流 `addActivity.detail`、worker 报告/提问正文 `worker.text`、prompt/规格/MR 描述模板、Octo 群聊/通知/评论回复文案。
5. 纯外部自由文本：`messageOf(error)` 直接抛出的错误、远端 API/git/磁盘错误原文、外部 CLI 输出、用户与工单自由文本（只作为 `values.detail` 或原样保留，不翻译）。
6. 仅英文的程序错误（按设计 Q1 决策保持原样）：`push_failed`、`mr_lookup_failed`、`publishTicket` 英文校验、`guard_failed`/`commit_failed` 外层英文等。
7. 既有 twin 的已知措辞差异：`executor.push-not-allowed` 词条短句与 Host 长句不一致，按「已有 twin 不改」约定保留并记录为风险。
8. `executor.no-usable-bot` 是防御性分支：正常配置路径会先被 bot 文件/解析校验拦截，运行时测试无法稳定触发该分支，仅补 twin 与词条并做客户端渲染断言。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过（32 modules，1204318 bytes）；`node scripts/check-keys.mjs` OK（236 Host reason codes，中英 814 shared keys）；`npm run types` 与 `npm run check:js` 通过；`node --test lib/live/*.test.js` 1915/1915 通过（含新增 8 项）；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 退出码 0（新增 UC-I18N-DELIVERY-REASONS-02 三类英文渲染与未知 code 回退断言通过）。

### 对齐既有词条 executor.push-not-allowed 与 Host 两处原文

背景：G-000015 记录了既有 twin `executor.push-not-allowed` 的客户端词条只覆盖短句、与 Host 长句不一致的风险：`lib/live/executor.js` 两处共用该 code，短句（`publishHeld`）只有设置入口与打开后再交付，长句（`publishTicket`）还包含改动保留在工作树、可再发布或忽略并清理。中英文界面因此缺少长句里的说明。

修改点：
- `client/src/i18n.js`：仅扩充 `reason.executor.push-not-allowed` 的 zh 与 en 文本，使其同时覆盖两处 Host 原文的全部信息段（`设置 → 执行器`/`允许推送`、再交付、改动已保留在工作树、再发布、忽略并清理这张工单）；保留既有键与空占位符，其余词条（含 `routes.push-not-allowed`）不变。
- `lib/live/executor.js`：两处 Host 原文一字未改。
- `lib/live/executor.test.js`：把两处拒绝场景的正则断言升级为 Host 原文全文精确断言及 `executor.push-not-allowed` code 断言。
- `scripts/render-check.mjs`：新增 `UC-I18N-PUSH-NOT-ALLOWED-01/02` 断言，验证中文与英文渲染均包含全部信息段，且短、长两种 Host 输入都命中扩充后的同一字典完整句。
- `client/index.js` 与 `client/index.js.map`：重建并同步构建产物。

验证：`node --check index.js` 通过；`node scripts/build-client.mjs --check` 通过（32 modules，1239876 bytes）；`node scripts/check-keys.mjs` OK（1500 literal keys、1065 shared keys、2128 page-local keys、503 Host reason codes；585 static twin code occurrences，2 dynamic code，0 dynamic values）；`npm run types` 与 `npm run check:js` 通过；`node --test lib/store.test.js lib/live/*.test.js` 1937/1937 通过；`node --test scripts/release.test.mjs` 12/12 通过；`node scripts/render-check.mjs` 退出码 0（新增 2 项断言通过，0 项失败；1 项既有 SKIPPED）；`npm run proto:parity`、`proto:coverage`、`proto:values`、`check:states`、`check:routes`、`check:docs` 均通过。

### Claude CLI worker 从 result 事件提取并上报归一化用量

背景：`parseClaudeStream` 只取文本与结果事件，不读取 Claude CLI `result` 事件中的 `usage`，导致 Claude 后端的 worker 节点永远不回报用量，结算后进入 token 保守冻结，直到操作者显式豁免。

修改点：`lib/live/worker-cli.js` 的 `parseClaudeStream` 以最后一条 `result` 事件为准，将 `input_tokens`/`output_tokens` 归一化为 `{ input_tokens, output_tokens, total_tokens }`（`total_tokens = input_tokens + output_tokens`，缓存不计费），仅在 `cache_read_input_tokens` 为有效非负安全整数时附带 `cached_input_tokens`；缺失或非法用量不产出 `usage` 字段、不回退前一条 result、不写 0。`runCliWorker` 既有条件透传保持不变（缺失时结果不含 `usage` 键）。`lib/live/worker-cli.test.js` 补 AC-WF-CLAUDE-USAGE-01/02 断言；`lib/live/executor.test.js` 补 AC-WF-CLAUDE-USAGE-03 端到端断言（按上报 `total_tokens` 记账、缓存不计费、未上报/非法用量触发 conservative-hold，豁免后恢复且不伪造 `usageReported`/tokens）。

验证：定向单测 `node --test lib/live/worker-cli.test.js lib/live/executor.test.js lib/live/workflow-store.test.js` 355/355；全量 Host 测试 `node --test lib/store.test.js lib/live/*.test.js` 1889/1889；`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`、`node --test scripts/release.test.mjs`（12/12）与 `node scripts/check-docs.mjs` 均通过。

### 为路由内联程序错误补齐 routes.* 中英双语 twin 与客户端消费

背景：`index.js` 的路由层内联中文程序错误（执行器/推送预检、请求体与参数校验、未知待办/通知/信号/运行/工单/线程/接口、Octo 群/成员/用户读取包装、仓库/配置/恢复校验、引擎停止内联响应等）只有中文 `error`，英文界面仍显示中文；已有 `errorI18n` / `codedText` 链路可复用，但缺少路由层 code 与词条。

修改点：
- `index.js`：在保留所有原中文 `error`/`message` 逐字不变、原状态码、判定顺序和响应字段集合的前提下，为全部 54 个路由程序性中文错误生成点 additive 增加 `errorI18n: { code: 'routes.<原因>', values? }`（`ActionError` 走 `extra`，`send` 内联响应与 `BodyTooLarge` catch 走顶层字段）；动态 id/名称/状态/数字/方法/路径进入 `values`，包装保留的外部 `detail` 仅作为 value 不翻译；新增内部 `CodedError` 供 `eval.decision.tokenFile 未配置` 内层错误携带 code 并映射为组合 code `routes.eval-token-save-failed-missing-file`；引擎停止的可选前缀拆为 `routes.engine-stopped-reload` / `routes.engine-stopped-reload-sent`，UAT 地址缺失按有无仓库名拆为 `routes.uat-url-missing` / `routes.repo-uat-url-missing`。
- `client/src/i18n.js`：在 `reason` 字典补全 54 个 `routes.*` 的 `zh`/`en` 词条，`zh` 逐字等于 Host 原文，占位符与 Host `values` 一一对应，沿用 `codedText` 消费，未知 code 回退原文；重建 `client/index.js` 与 `client/index.js.map`。
- `scripts/check-keys.mjs`：Host reason code 扫描范围加入 `index.js` 中的 `routes.*` 字面量，要求中英词典均覆盖。
- 测试：新增 `lib/live/i18n-route-errors.test.js`（54 个 code 静态覆盖、词典占位符与 Host `values` 一致、英文渲染/中文保持/未知 code 回退）；`lib/live/api.test.js` 增补执行器未启用、请求体非法/过大、推送预检、未知实体/接口、Octo 包装、配置校验、UAT、eval token 组合 code 与引擎停止内联 `errorI18n` 断言；`scripts/render-check.mjs` 增补 UC-I18N-ROUTE-ERRORS-02 的英文三类代表、包装 detail、中文保持与未知 code 回退断言。

覆盖 code 清单（54 个）：
```
routes.executor-disabled, routes.push-not-allowed, routes.body-not-json
routes.engine-stopped-reload, routes.engine-stopped-reload-sent, routes.action-required
routes.inbox-unknown, routes.inbox-blocking, routes.notification-unknown
routes.notification-not-resendable, routes.signal-unknown, routes.signal-replay-unavailable
routes.signal-accept-unavailable, routes.signal-label-unavailable, routes.operation-unknown
routes.metrics-window-invalid, routes.octo-groups-read-failed, routes.octo-members-read-failed
routes.uid-required, routes.octo-user-read-failed, routes.repo-save-failed
routes.token-must-be-string, routes.octo-token-save-failed, routes.eval-token-file-missing
routes.eval-token-save-failed, routes.eval-token-save-failed-missing-file, routes.repo-not-found
routes.uat-url-missing, routes.repo-uat-url-missing, routes.settings-history-id-required
routes.settings-restore-failed, routes.settings-watch-chats-invalid, routes.settings-chat-repos-invalid
routes.repo-unknown, routes.settings-chat-not-watched, routes.route-must-be-object
routes.backend-disabled, routes.deliverable-unknown, routes.ticket-not-found
routes.merge-repair-push-disabled, routes.merge-repair-not-blocked, routes.merge-repair-not-conflict
routes.ticket-unknown, routes.ticket-candidate-restore-running, routes.gate-action-invalid
routes.answer-required, routes.ticket-automation-unavailable, routes.ticket-not-publishable
routes.thread-unknown, routes.evidence-compare-missing, routes.evidence-not-found
routes.engine-endpoint-unknown, routes.api-unknown, routes.body-too-large
```

未覆盖自由文本族（按设计不编码、不伪造 `routes.*`）：包装保留的外部 `error.message` / Octo 与远端返回 / 用户输入 / 日志（仅作 `values.detail` 原样带入）；`saveBots` / `verifyBackend` 原始 `error.message` 透传；写入 Ticket 时间线的 `发布 MR 失败：...` 提示（非 HTTP 错误响应）；异步失败返回体；既有英文程序性/访问控制错误（`invalid URL encoding`、`not found`、`goal access policy unavailable`、`goal access denied`、`live engine is not ready`、`ticket ... is not waiting for a gate decision`）；早期已有 `invalidI18n` / `cleanupFailedI18n` 与 `engine.*` / `goals.*` / `executor.*` / `workflow.*` twins 保持不变。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（32 modules，up to date）、`node scripts/check-keys.mjs`（OK：1499 literal keys、430 Host reason codes）、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`（1924/1924）、`node --test scripts/release.test.mjs`（12/12）、`node scripts/render-check.mjs`（exit 0；1 个既有 UAT 跳过）、`node scripts/check-docs.mjs` 全部通过。

### 为目标动作程序错误补齐 goals.* 中英双语 twin 与路由透传

背景：`lib/live/goals.js` 面向 API/面板的程序性中文错误（目标 CRUD、轮次/阶段推进、范围/纠偏、预算/用量豁免、动作/确认/取消/归档、工作流契约/节点/补证/例外/签收等）只带中文 `message`，英文界面仍显示中文；5xx 路由响应也未透传已有 `error.i18n`。

修改点：
- `lib/live/goals.js`：在保留原中文 `message`（逐字不变）、原 `httpStatus`、抛错位置与判定顺序的前提下，为全部 `goalError` 生成点（含 waiver 拒绝表与动态兜底分支、台账/仓库模板包装、`WorkflowStoreError` 4xx 重建）附加 `error.i18n = { code: 'goals.<区域>-<原因>', values? }`；`values` 仅含数据或明确不翻译的外部 detail，中文兜底文案拆为独立 code（如台账持有者 `goals.ledger-held-by-instance` / `goals.ledger-held-by-other`、被测版本已变 / 未确认、签收回执问题 / 不一致）；已有 twin 与纯外部自由文本不改。
- `index.js`：4xx 既有 `errorI18n` 行为不变；500/503 分支在现有 `{ error }` 上 additive 增加 `errorI18n`（仅当 `error?.i18n?.code` 存在）。
- `client/src/i18n.js`：补全 139 个 `goals.*` 的 `zh`/`en` 词条，`zh` 逐字等于 Host 原文，占位符与 Host `values` 一一对应，沿用 `reason` 字典与 `codedText` 消费；未知 code 回退原文。重建 `client/index.js` 与 `client/index.js.map`。
- `scripts/check-keys.mjs`：扫描范围扩展到 `lib/live/goals.js` 与 `goals.*` 前缀 code。
- 测试：新增 `lib/live/i18n-goals-errors.test.js`（词典/占位符/静态覆盖、目标生命周期错误、工作流动作错误、台账初始化失败）；`lib/live/api.test.js` 增补 404/500 路由 `errorI18n` 透传断言；`scripts/render-check.mjs` 增补 UC-I18N-GOALS-ERRORS-02 的英文渲染（CRUD、豁免校验、台账/工作流包装、中文保持、未知 code 回退）断言。

覆盖 code 清单（139 个）：
```
goals.ac-goal-done, goals.ac-id-required, goals.ac-request-conflict
goals.ac-result-invalid, goals.ac-table-missing, goals.ac-unknown-contract
goals.ac-unknown-spec, goals.accept-decision-unparseable, goals.accept-evidence-changed
goals.accept-evidence-changing, goals.accept-evidence-original-changed, goals.accept-evidence-unsettled
goals.accept-goal-state, goals.accept-hard-rule-not-exemptible, goals.accept-input-required
goals.accept-needs-target, goals.accept-not-applied, goals.accept-original-changed
goals.accept-original-invalid, goals.accept-outcome-invalid, goals.accept-read-problem
goals.accept-receipt-mismatch, goals.accept-receipt-problem, goals.accept-request-conflict
goals.accept-scene-changed, goals.accept-template-invalid, goals.accept-upstream-pending
goals.assign-bot-id-invalid, goals.bind-needs-confirm, goals.bot-id-invalid
goals.cancel-not-queued, goals.candidate-changed-confirm, goals.candidate-sha-invalid
goals.confirm-not-applied, goals.contract-revision-changed-action, goals.contract-revision-changed-bind
goals.contract-revision-changed-confirm, goals.contract-revision-changed-evidence, goals.correction-empty
goals.correction-goal-done, goals.correction-kind-invalid, goals.draft-missing
goals.draft-unknown, goals.engine-disposed, goals.evidence-goal-done
goals.evidence-note-required, goals.evidence-note-too-long, goals.evidence-request-conflict
goals.evidence-request-id-required, goals.evidence-request-id-too-long, goals.exception-failure-changed
goals.exception-goal-done, goals.exception-no-failure, goals.exception-rejected
goals.exception-scene-changed, goals.finding-already-resolved, goals.finding-category-manual
goals.finding-code-defect-manual, goals.finding-contract-revision-changed, goals.finding-decision-corrupt
goals.finding-decision-stale, goals.finding-original-corrupt, goals.finding-original-problem
goals.finding-request-conflict, goals.finding-resolution-required, goals.finding-resolved-by-other
goals.finding-snapshot-changed, goals.finding-snapshot-missing, goals.finding-target-mismatch
goals.finding-unknown, goals.goal-missing, goals.goal-not-workflow
goals.goal-not-workflow-hint, goals.goal-unknown, goals.goals-not-loaded
goals.ledger-exists, goals.ledger-held-by-instance, goals.ledger-held-by-other
goals.ledger-init-failed, goals.ledger-taken-over, goals.node-action-invalid
goals.node-request-conflict, goals.node-retry-invalid, goals.node-unknown
goals.objective-length, goals.old-run-busy, goals.repo-template-invalid
goals.repo-unknown, goals.reservation-id-required, goals.reservation-id-too-long
goals.reservation-unknown, goals.resume-done, goals.resume-state-invalid
goals.scope-done, goals.sequence-overflow, goals.sequence-unavailable
goals.start-blocked-by-converging, goals.start-not-queued, goals.stop-done
goals.target-required-confirm, goals.target-required-import, goals.validation-import-empty
goals.validation-import-gaps, goals.validation-import-invalid, goals.waiver-accounting-hold
goals.waiver-already-waived, goals.waiver-changed, goals.waiver-changed-since-decision
goals.waiver-decision-corrupt, goals.waiver-decision-mismatch, goals.waiver-decision-missing
goals.waiver-decision-unparseable, goals.waiver-goal-state, goals.waiver-ledger-blocked
goals.waiver-ledger-state, goals.waiver-reason-required, goals.waiver-reason-too-long
goals.waiver-rejected, goals.waiver-released, goals.waiver-reported
goals.waiver-request-conflict, goals.waiver-request-id-invalid, goals.waiver-reservation-state
goals.waiver-reservation-unknown, goals.waiver-reserved, goals.workflow-contract-missing
goals.workflow-ledger-rejected, goals.workflow-stop-request-failed, goals.workflow-target-changed-action
goals.workflow-target-changed-confirm, goals.workflow-target-changed-evidence, goals.workflow-target-changed-finding
goals.workflow-target-unconfirmed-ac-record, goals.workflow-target-unconfirmed-action, goals.workflow-target-unconfirmed-confirm
goals.workflow-target-unconfirmed-evidence, goals.workflow-target-unconfirmed-finding, goals.write-unverified
goals.writer-stopped-lifecycle
```

未覆盖自由文本族（按设计不编码、不伪造 `goals.*`）：外部/跨模块错误正文与包装 detail（仓库模板校验明细、文件系统/写入错误、git/worker/远端响应、`WorkflowStoreError` 原 message、waiver `outcome.reason` 与 `detail`、finding `problem`/`check.errors`、导入 gaps 与字段校验 errors、`readProblem`/回执 `problem`、验证证据/报告文本）、用户输入与自由说明（objective、note、reason、补证说明等）本身，以及英文加载错误 `'unexpected goals document'`；早期已有 twin（`engine.*`、`executor.*`、`workflow.*` 等）保持原样。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js scripts/release.test.mjs`、`node scripts/render-check.mjs`、`node scripts/check-docs.mjs` 见交付验证结果。

### 加固工作流豁免用量 store 层的操作者校验与台账兼容

背景：`WorkflowStore.waiveAttemptUsage` 此前不校验 `actor`，直接写入 `actor: actor ?? null`；缺失或非字符串操作者产生的豁免记录会让 `workflowStructureProblem` 在重载时判定结构损坏并进入只读 `blocked` 状态，台账不可用。

修改点：`lib/live/workflow-store.js` 抽取与结构校验一致的 `validWaiverActor`（非空且 trim 后非空的字符串，或非数组普通对象且至少一个值为非空字符串），在 `waiveAttemptUsage` 进入 `try`/`atomic` 前校验并抛出 `WorkflowStoreError(400)`，非法操作者（省略、undefined、null、空串/空白串、数字、布尔、数组、空对象及全空值对象）不改写 `usageWaiver`、预算、`accountingHolds` 或 state 文件字节，同 `decisionRef` 重放同样先被拒绝；合法对象与字符串 `actor` 保持调用方传入形态写入；`workflowStructureProblem` 复用同一判定，保持合法 `usageWaiver` 与历史无豁免台账可读、损坏仍判 blocked。`lib/live/engine-goals.test.js` 与 `lib/live/goals.test.js` 补充服务端注入操作者（含伪造 `actor` 被忽略、缺省 `actor` 回退、字符串归一化）、requestId 重放与 409 冲突、台账重载不 blocked 的回归断言；`lib/live/workflow-store.test.js` 补充 AC-WF-WAIVE-HARDEN-01/03 的拒绝字节不变、合法写入重载与三类台账结构断言。覆盖 UC-WF-WAIVE-HARDEN-01/02/03。

验证：`node --test lib/store.test.js lib/live/*.test.js`（1882/1882）；`node --test lib/live/workflow-store.test.js lib/live/goals.test.js lib/live/engine-goals.test.js lib/live/workflow-run.test.js`（384/384）；`node --test scripts/release.test.mjs`（12/12）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`node scripts/render-check.mjs`、`node scripts/check-docs.mjs` 均通过；移除 actor 校验的变异验证中 AC-WF-WAIVE-HARDEN-01 断言失败，恢复后通过。

### 为引擎状态、自检与投影说明补齐 status.* 中英双语 twin 与客户端消费

背景：动作错误与路由错误已双语化，但 `lib/live/engine.js` 及其直接状态来源里的引擎状态详情、配置自检、readiness、列表过滤原因、后端核验/冒烟 reason 与 `lastStatus` 等程序生成说明仍只有中文；同时 `sourceStatuses` 丢 `detailI18n`、`backendStateOf` 丢 `reasonI18n`、`status()` 丢 `disabledReasonI18n`，英文界面下这些说明仍显示中文。外部自由文本与活动流正文按设计不编码，已有 twin（`engine.*`、`routes.*`、`workflow.*`、`executor.*`、`ci.*`、`goals.*`）保持不变。

修改点：
- `lib/live/engine.js`：在原有中文字段逐字不变、判定顺序与字段顺序不变的前提下，additive 增加 `<field>I18n = { code: 'status.*', values? }` twin：
  - 列表过滤原因：`filteredMessagesOf` 每行新增 `reasonI18n`（`status.filter.*`，含高风险主题走 `values.topic`；无 topic 时用独立变体 `status.filter.high-risk-generic` 承接既有中文兜底 `命中高风险主题（生产 / DDL / 合并 / 密钥）`，未知 code 不附 twin 并保持 `reason = code` 回退）；
  - 来源状态详情：`octoStatusOf` / `repoStatusOf` 新增 `detailI18n`（`status.source.octo.*`、`status.source.repo.*`，仓库名走 `values.repo`），`sourceStatuses` 的 Octo 卡与仓库卡透传 `detailI18n`；`loaded.error` / `stored.detail` 外部观测不编码；
  - 配置自检：`testConfig` 的未知仓库 `errorI18n` 与 `checks[].detailI18n`（`status.selfcheck.*`，HTTP 状态/耗时走 `values.status` / `values.ms`），Node 版本、仓库路径、`loaded.error`、`error.message` 外部观测不加 twin；
  - readiness：`shadowReadiness` 返回 `reasonI18n`（`status.readiness.*`），`judgeFor` 透传，`status().eval.decision` 新增 `disabledReasonI18n`；
  - 后端核验/冒烟：`backendStateOf` 的 `checking` 与失败 smoke reason 透传 `reasonI18n`，`runSmoke` 保存失败时的 `reasonI18n` / catch 产生的 `smoke-crashed` twin；`lastStatus` 的 Octo token 缺失、`live.json enabled`、引擎未启用、配置缺失、启动失败（`errorI18n`）均带 twin；`status().engine.last` 为完整 `lastStatus`，`engine.lastError` 仅在来自 `lastStatus` 时透传 `lastErrorI18n`，状态里的外部 `lastError` 不带 twin；`addActivity.detail` / 外部 `result.error` 不编码。
- `lib/live/backend-capability.js`：`cliVersionOf` 的 `errorI18n` 与 dsh/CLI 可用性 `reasonI18n`（`status.backend.*`）。
- `lib/live/backend-smoke.js`：派生的网络/输出诊断拆出结构化 parts 但原文逐字不变，所有 `runBackendSmoke` 失败/成功分支附 `reasonI18n`（CLI 命令、路径、退出码、输出尾部、超时秒数走 `values`）。
- `client/src/i18n.js`：`reason` 词典补齐全部 58 个 `status.*` code（字典键 `reason.status.*`）的中英成对词条，占位符与 Host `values` 一致，沿用 `codedText` 消费，未知 code 回退原文。
- 客户端消费：`client/src/source.js` 来源详情与信号/过滤原因优先 `reasonI18n` 并保持旧 `reasonCode` 回退，新增 `filteredReasonText`；`client/src/settings.js` 自检错误/检查详情、后端 reason、判定模型 readiness 行消费 twin；`client/src/live-ui.js` 问题投影中的引擎与来源详情消费 twin；`client/src/overview.js`、`client/src/execution.js` 的 `lastError` 消费 `lastErrorI18n`；重建 `client/index.js` 与 `client/index.js.map`。
- 测试与校验：新增 `lib/live/i18n-engine-status.test.js`（过滤原因全 code 与未知回退、来源/自检/readiness/后端/引擎 lastStatus 与 lastError 投影 twin、外部文本无 twin）；更新 `lib/live/backend-capability.test.js`、`lib/live/backend-smoke.test.js`、`lib/live/engine.test.js` 现有期望与 twin 断言；`scripts/render-check.mjs` 新增 UC-I18N-ENGINE-STATUS-02 英文三类（状态/来源详情、自检/readiness、过滤/后端 reason）、中文保持、未知 code 回退断言；`scripts/check-keys.mjs` 扫描 `backend-capability.js`/`backend-smoke.js` 的 Host `status.*` code，并校验同一 code 的中英占位符一致。

覆盖 code 清单（58 个）：
```
status.filter: context-only, high-risk, high-risk-generic, source-not-watched, sender-not-allowed, not-text,
  model-skip, model-risk, model-uncertain
status.source: octo.config-missing, octo.trigger-disabled, octo.token-missing, octo.poll-failed,
  repo.executor-disabled, repo.gitlab-token-missing
status.selfcheck: unknown-repo, config-readable, config-missing, token-configured, token-missing,
  fetch-unavailable, http, project-missing, disabled, enabled
status.readiness: mode, endpoint-missing, token-missing
status.backend: dsh-no-preset-service, dsh-default-preset, dsh-preset-resolved, dsh-preset-missing,
  checking, evidence-missing, evidence-valid, cli-version-changed, cli-version-changed-unknown,
  cli-missing, cli-version-unreadable, cli-command-missing, smoke-no-command, smoke-cli-missing,
  smoke-exit-code, smoke-exit-output, smoke-exit-network, smoke-no-ok, smoke-timeout,
  smoke-timeout-output, smoke-timeout-network, smoke-spawn-failed, smoke-passed,
  smoke-passed-unknown, smoke-crashed
status.engine: octo-token-missing, live-enabled, disabled, config-missing, start-failed
```

未覆盖家族（按设计不编码外部自由文本/未纳入本票的程序文本）：
- 外部观测与用户输入：`messageOf(error)` / 路由 `error`、`loaded.error`、`stored.detail`、Git/磁盘/CLI/远端输出、`addActivity.detail`、`state.lastError`、`judgeFor` 中的外部错误、`result.error`；
- 未纳入本票的既有程序说明：`deriveInboxItems` 的标题/摘要、`prompts.note`、`dispatch.js` 文案、`doc.sources.octo.detail` 事件游标、规则/决策 `reason` 列表文本、工单标题/预览等；这些字段保持原文，后续按同一 twin 约定单独覆盖。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（32 modules，up to date）、`node scripts/check-keys.mjs`（OK：1500 literal keys、1065 shared keys、2128 page-local keys、430 Host reason codes）、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`（1929/1929）、`node --test scripts/release.test.mjs`（12/12）、`node scripts/render-check.mjs`（exit 0；1 个既有 UAT 跳过）。

### 增加 i18n 词条覆盖守护验收规格

背景：`scripts/check-keys.mjs` 的 Host reason code 盘点只统计 430 个 `reason.*` 词条，未覆盖 G-000018 新增的 `status.*` 等程序 twin code，新增 code 词条缺失或占位符不一致无法在本地/CI 闸门被拦住。

修改点：新增 `docs/specs/use-cases/i18n-coverage-guard.md`，定义 UC-I18N-COVERAGE-GUARD 与三条单测 AC（全量 Host code 盘点与占位符校验、既有检查不回退、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加交付与投递程序原因双语化验收规格

背景：工作流节点原因已按「原文 + 稳定 code」双发，但 `executor.js` 的交付持有/闸门文案与 `engine.js` 的投递/执行错误仍只有中文，英文界面只能回退中文显示。

修改点：新增 `docs/specs/use-cases/i18n-delivery-reasons.md`，定义 UC-I18N-DELIVERY-REASONS 与三条单测 AC（Host 程序原因双发、客户端字典与英文渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加引擎状态与自检投影说明双语化验收规格

背景：动作错误和路由错误已双语化，但 `lib/live/engine.js` 的状态详情、自检、readiness、列表过滤原因等非动作说明字段仍只有中文，且客户端投影会丢弃部分 twin（`sourceStatuses` 丢 `detailI18n`、`backendStateOf` 丢 `reasonI18n`），英文界面显示中文。

修改点：新增 `docs/specs/use-cases/i18n-engine-status.md`，定义 UC-I18N-ENGINE-STATUS 与三条单测 AC（Host 说明双发与投影透传、客户端字典与英文渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加目标动作程序错误双语化验收规格

背景：G-000015 只为 `goalError` 增加可选 twin 透传，`lib/live/goals.js` 其余程序性中文错误（目标 CRUD、轮次/阶段、预算、动作校验等）仍无稳定 code，英文界面只能回退中文。

修改点：新增 `docs/specs/use-cases/i18n-goals-errors.md`，定义 UC-I18N-GOALS-ERRORS 与三条单测 AC（Host 错误双发、客户端字典与渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加 executor.push-not-allowed 词条对齐验收规格

背景：G-000015 记录既有 twin `executor.push-not-allowed` 英文/中文词条短句与 Host 长句不一致，保留为风险。本规格有意修正这一条，使译文完整对应 Host 原文三段信息。

修改点：新增 `docs/specs/use-cases/i18n-push-not-allowed.md`，定义 UC-I18N-PUSH-NOT-ALLOWED 与三条单测 AC（词条对齐、渲染断言、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加路由内联程序错误双语化验收规格

背景：`lib/live/goals.js` 等核心原因已双语化，但 `index.js` 路由内联 `ActionError`/响应错误（执行器未启用、参数校验、未知待办/通知/信号/运行、配置保存等）仍只有中文。

修改点：新增 `docs/specs/use-cases/i18n-route-errors.md`，定义 UC-I18N-ROUTE-ERRORS 与三条单测 AC（Host 路由错误双发与透传、客户端字典与渲染、盘点回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加后端冒烟版本探测可注入化验收规格

背景：`backend-smoke.test.js` 的版本证据用例依赖真实 `--version` 子进程与 3000ms 超时，在并行测试负载下偶发超时，会让工作流工单停在 `gate-blocked`。

修改点：新增 `docs/specs/use-cases/test-smoke-version-seam.md`，定义 UC-TEST-SMOKE-VERSION-SEAM 与三条单测 AC（版本探测测试缝、确定性用例、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加后端冒烟测试零真实版本探测验收规格

背景：G-000013 后 `backend-smoke.test.js` 其余用例仍触发真实 `--version` 子进程（3000ms 超时），复核已观察到约 3008ms 的探测超时，并行负载下仍可能阻塞 host-tests 闸门。

修改点：新增 `docs/specs/use-cases/test-smoke-zero-spawn.md`，定义 UC-TEST-SMOKE-ZERO-SPAWN 与三条单测 AC（全部用例注入版本探测、保留默认 ENOENT 覆盖、回归文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加单条 AC 请求补证验收规格

背景：产品设计把「补证」列为人对复核/验收的独立决定，但面板只有人工通过/不通过/撤回判定，没有可审计的 AC 补证请求。

修改点：新增 `docs/specs/use-cases/ui-ac-evidence-request.md`，定义 UC-UI-AC-EVIDENCE 与三条单测 AC（Host 补证动作与不可变记录、投影与客户端确认式入口、回归构建文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加原因文案双语补全验收规格

背景：面板剩余原因与摘要缺少英文字幕，需要可验证的验收条款驱动后续实现。

修改点：`docs/specs/use-cases/ui-reason-i18n.md` 定义 UC-UI-REASON 与三条 AC（workflow 原因/摘要、executor 与投递错误、key 覆盖与渲染回归）。

验证：规格表格字段与证据类型符合 `lib/live/specs.js` 解析要求；文档检查由 CI `test (22)` / `test (24)` 执行。

### 增加面板内豁免未上报用量验收规格

背景：`workflow.waive-usage` 已可用，但目标投影不暴露待豁免预留、面板也没有入口，操作者仍需调用 API 或脚本解除 token 保守冻结。

修改点：新增 `docs/specs/use-cases/ui-usage-waive.md`，定义 UC-UI-USAGE-WAIVE 与三条单测 AC（投影暴露待豁免预留、确认式豁免入口、回归与构建同步）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加 Claude CLI 用量上报验收规格

背景：`parseClaudeStream` 不读取 Claude CLI `result` 事件的 usage，Claude 后端 worker 节点因此永远不上报用量，触发 token 保守冻结。

修改点：新增 `docs/specs/use-cases/wf-claude-usage.md`，定义 UC-WF-CLAUDE-USAGE 与三条单测 AC（流解析归一化、CLI worker 透传、执行器结算与未知语义）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。

### 增加 DSH 进程内工作器用量上报验收规格

背景：DSH 后端 worker 不汇总 `assistant/message` 的 `usage`，导致每次结算后工作流因未上报用量触发 token 保守冻结。

修改点：新增 `docs/specs/use-cases/wf-dsh-worker-usage.md`，定义 UC-WF-DSH-USAGE 与三条单测 AC（用量聚合归一化、执行器记账结算、回归与文档）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI 执行文档与全量闸门。

### 增加工作流派单仓库与分支归属验收规格

背景：工作流目标派发的工单可能因 `goal.repoId` 缺失回落到默认仓库，工单分支元数据也取自顶层旧默认而非所选仓库。

修改点：新增 `docs/specs/use-cases/wf-goal-repo-binding.md`，定义 UC-WF-GOAL-REPO 与三条单测 AC（仓库继承、显式仓库不静默回落、分支元数据取自所选仓库）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。

### 增加工作流用量豁免人工收口验收规格

背景：未上报用量的 worker 尝试会让工作流预算保守冻结，目前只能手工改 `workflow/<goalId>/state.json` 解除，缺少可审计的面板动作。

修改点：新增 `docs/specs/use-cases/wf-usage-waive.md`，定义 UC-WF-USAGE-WAIVE 与三条单测 AC（豁免留痕、校验与幂等、恢复推进且只豁免指定尝试）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。

### 增加工作流用量豁免健壮性验收规格

背景：`WorkflowStore.waiveAttemptUsage` 省略 actor 会写入 `actor: null`，重载后结构校验会把台账判为 blocked。

修改点：新增 `docs/specs/use-cases/wf-waive-hardening.md`，定义 UC-WF-WAIVE-HARDEN 与三条单测 AC（store 层拒绝无效 actor、动作路径服务端注入回归、结构校验与旧台账兼容）。

验证：表格字段与证据类型符合 `lib/live/specs.js` 解析要求；CI `test (22)` / `test (24)` 执行文档与全量闸门。

## [1.6.1] — 2026-12-14

### 顶栏「收件箱待签」可点击进入对应工单

背景：四页签改版后收件箱 desk 不再可达，顶栏「收件箱待签 N 件」只是不可点击的文字，用户找不到待签工单入口。

修改点：`client/src/shell.js` 把有待签项的计数渲染为按钮，点击时 `GET engine/inbox` 并打开首个 blocking 项对应的工单详情（无 ticketId 时去来源或执行队列）；`client/src/live-ui.js` 补 tooltip 文案；`client/src/style.js` 补按钮样式；`scripts/render-check.mjs` 新增两条断言覆盖点击与跳转。

验证：`node --check index.js` 通过；`node scripts/check-keys.mjs`（1457/581/2081）；`npm run check:js`、`npm run types` 通过；`node scripts/render-check.mjs` 通过（含新增 2 条断言）。

### GitLab 合并冲突自动进入 merge-repair 自动修复

背景：`lib/live/engine.js` 的 `repairTick()` 只挑 `autoMerge.state === 'failed' && reason === 'conflict'` 的工单，这是
GitHub 合并 API 冲突路径写入的状态；GitLab 自动合并（`verifyMode: 'web-uat'`）走 `mergeBlockerOf` / `autoMergeRecord`，
冲突记录为 `state: 'blocked', reason: 'conflict'`，导致 GitLab 仓库（如 ml-ebs）合并冲突时不进自动修复，只能人工点「修复」。

修改点：`lib/live/engine.js` 的 `repairTick()` 过滤条件接受 `autoMerge.state` 为 `failed` 或 `blocked` 且
`autoMerge.reason === 'conflict'` 的 `merge-blocked` 工单，其余守卫（`AUTO_REPAIR_LIMIT=2`、`repairPending`、`stop`、
`paused`/`allowMerge`、非冲突原因不触发）保持不变；`lib/live/engine.test.js` 补充 GitLab `blocked/conflict` 派发与
`blocked` 非冲突不派发、预算/停止/暂停守护用例。

验证：`node --test lib/live/engine.test.js`、`node --test lib/live/*.test.js` 全绿（见执行器闸门）。

同时修复：`scripts/isolated-verify.mjs` 在调用 Host `/superagent/api/engine/config` 前，用启动 URL 的 token 换取
Host 下发的 `dsh-auth-*` 会话 cookie 并随请求带上，避免隔离闸门在新版 DSH Web 鉴权下被 401 拦下。

## [1.6.0] — 2026-12-14

### 驾驶舱改为目标表 + 详情抽屉

背景：驾驶舱的窄栏卡片列表在目标数超过 6 个时，进度与待办要逐卡滚动才看得全；重新设计按用户选定的「Linear 式问题台」
方向，把目标列表整宽化，详情改成右侧抽屉，抽屉里保留原目标头 / 完成条件 / 验收证据 / 协作链 / 工单泳道。

修改点：`client/src/cockpit.js` 去掉 Rail，新增 GoalTable（四个筛选 chips 带计数、六列表格、
`通过/总数 AC`、表底 `rail-note` 入口提示、bar 右侧「新建目标」）与常驻抽屉（GoalSheet 始终挂载，`hidden` 收起，
× 与 Escape 关闭）；`client/src/style.js` 新增 `.sa-ck2-*` 样式与 980px / 720px 容器查询；
`scripts/render-check.mjs` 把驾驶舱断言从「目标栏卡片 + 目标头」改成「表格行 + 抽屉」；
`docs/pages.md` 驾驶舱小节同步；新增 `PRODUCT.md` 产品契约（重构时页面与结论/下一步口径）。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`（30 modules）、`node scripts/check-keys.mjs`
（1400/562/2014）、`npm run types`、`npm run check:js` 全通过；`node --test lib/live/*.test.js` pass 1166 fail 0；
`node --test scripts/release.test.mjs` 通过；`node scripts/render-check.mjs` 523/523 通过（SKIPPED 1 为单独跑时的已知项）。

### A0 存储增加同事务请求回执及严格 JSON 身份

背景：唯一写者基础尚不能在本地提交确认丢失后按原请求核对，JSON 普通解析还会吞掉重复键。

修改点：新 SQLite schema 2 增加回执/事件；业务变化、事件与回执同事务，主体/作用域/请求键相同且内容一致返回原回执，内容冲突拒绝；读取重核权限，事件序号保持字符串。严格 UTF-8/JSON 重复键检查、256 KiB/深度限制和排序键冻结快照生成请求 SHA-256。schema 1 升级需显式授权，失败回滚。仅内部存储组件，不接服务/Engine/外部动作，也不替代命令族授权。

验证：存储/请求/回执 61/61，Node 22.23.5 与 24.22.2 均通过，checkJs 通过。覆盖重启去重、读写撤权差异、提交确认丢失、异步回调拒绝、回执损坏、超过安全整数的序号、序号耗尽及升级 DDL 中断。完整门禁结果见交接；完整 A0 与真实 CLI/Octo 尚未验收。

### 增加 A0-A 独立内核存储及跨进程唯一控制基础

背景：完整协同详细设计要求先验证独立内核、唯一控制与持久 ownerEpoch，现有嵌入式 Engine 不代表该架构已完成。

修改点：新增显式初始化的 SQLite 窄适配，生命周期 EXCLUSIVE 锁保护目录唯一控制，权威库 WAL/外键/FULL 同步；接管提交递增 epoch，未知版本/模式/旧材料拒绝写，旧或泄漏句柄拒绝继续，异步事务回滚，提交结果不可核对则冻结当前句柄。仅存储基础，不启动服务、不接 Engine、不迁移或自动切独立模式。

验证：30 项使用临时目录及真实 Node 子进程，覆盖占用拒绝、SIGKILL 后释放/epoch 延续、事务异常、提交丢失确认、旧句柄、未知版本/模式及文件保护。Node 22.23.5 和 24.22.2 各 30/30，SQLite 3.54.1，Node 22 实验性警告保留，checkJs 通过；完整门禁结果见交接。不宣称 A0.1、真实 CLI/DSH/迁移或完整 AC 通过。

### 任务交接卡：冻结候选直接打开精确差异

背景：任务交接卡已把目标、契约、最近一次运行、冻结候选、交付、未决与下一步放到同一屏。按真实 C1 状态快照
`tkt_8bf445bf938d4ea4` 的最新 Run `run_9b8017dee06b49b4`（候选 `cand_4d835131806e0392`）核对时，卡片只显示候选 commit
文本：接手人仍要先翻到运行记录，再点「审阅候选差异」。同一张卡的闸门、答问、失败、验收未决项已经能跳到对应区块，
缺的是候选这一条精确入口。

修改点：`client/src/ticket-detail.js` 的 `TicketHandoffCard` 把冻结候选的 commit 改成可点的文本链接，点击调用
`onReviewCandidate`；`TicketDetail` 接到既有的 `openDiff(undefined, run)`，与运行记录里的「审阅候选差异」共用同一条
`GET engine/ticket/:id/diff?runId=…&candidateId=…` 请求，不新增 Host 接口。`docs/pages.md`、`docs/handoff.md` 同步卡片现状，
交接页顺带把 #167/#168/#170 已合入、当前无开放 PR 的事实写回。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1397/562/2003）、`npm run types`、
`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（526 条 0 失败，1 项 UAT 夹具跳过）全绿。新增断言覆盖：交接卡出现标题为「审阅候选差异」的
候选按钮；点击后请求精确到 `tkt_demo_failed` 的 `run_demo_candidate` / `cand_demo1`。本轮未启动真实 DSH 实例；
真实 C1 状态只作只读快照核对，未新增模型调用或外部交付。

### 工单详情新增「任务交接」卡

背景：`docs/handoff.md` 提出「面板中的任务交接」——接手的人（换会话、换人审阅）最缺的是同一屏看到「依据哪个契约、
最近一次运行为什么停、候选与交付在哪、还有什么没做、下一步做什么」。此前这些事实分散在需求、改动内容、运行记录与验收里，
要翻四处才能拼出来。

修改点：`client/src/ticket-detail.js` 新增 `TicketHandoffCard`（复用 `ticketView` 的既有投影，不新增 Host 接口）与
`handoffNextStep` / `handoffOpenItems` / `handoffExcerpt`：目标、契约（仓库范围 · 策略版本 · 强度）、最近一次运行
（状态 · run 链接 · 停止原因）、冻结候选、交付 MR 组成事实行，下面接已完成（交接摘要首行 + 改动文件数 + 上一次运行）、
未决（只列要人来做的等待：答问 / 闸门 / 失败 / 未知退出 / 流水线持有 / 待验收）、下一步（工单已交付则说「已验收，无待办」，
不复述运行留下的 nextAction）。卡片插在需求之后、改动内容之前，并加进页头跳转（7 → 8 项）；中英文 key 同步。
`scripts/render-check.mjs` 的 fixture 运行补 `handoff`，新增 4 条断言（位置、事实行、摘要、待验收工单的下一步）并更新跳转计数。
`docs/pages.md`、`docs/handoff.md` 记录卡片现状。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1397/562/2003）、`npm run types`、
`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（524 条 0 失败）全绿；独立实例（`DSH_SUPERAGENT_STATE_DIR=/tmp/sa-handoff-card-dev`，
端口 65306）在真实工单 `tkt_444dd66deb044bf1` 上核对：卡片读作「契约 ml-ebs · octo-pilot-v1 · 明确请求 / 运行 交付时：等待 CI ·
run_ee0c76… 完成 / MR #120 / 已完成 <摘要> / 未决 没有记录在案的等待项 / 下一步 已验收，无待办」。

### 任务交接卡增加闸门摘要与验收证据行

背景：交接卡已经能打开冻结候选、下一步和原 Run，但「闸门是否通过」「验收证据是否存在」仍要往下翻到对应区块。
接手人判断能否推进时，这两项和候选同样关键；卡片承诺「每条事实都带能追溯的来源」，闸门与证据也应在一屏内说明。

修改点：`client/src/ticket-detail.js` 的 `TicketHandoffCard` 新增两行：
- **闸门**：待决定时显示闸门名；有结果时按退出码/超时统计「通过 / 未通过」，并带「查看闸门结果」跳到闸门区块。
- **验收证据**：汇总合并状态（目标分支已合入）、UAT 可达性与状态码、构建是否变化，并带「查看验收证据」跳到验收卡。
没有闸门结果或不含这些证据时对应行不渲染，避免用空话占位；完整明细仍由既有区块和卡片承载。
`docs/pages.md`、`docs/handoff.md` 同步。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1407/562/2013）、`npm run types`、
`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（537 条 0 失败，1 项 UAT 夹具跳过）全绿。新增断言覆盖：交接卡出现「2/2 通过」与
「已合入目标分支 · UAT 可访问」摘要；点「查看闸门结果」切到闸门结果，点「查看验收证据」切到验收卡。
未启动真实 DSH 实例，证据来自固定夹具。

### 任务交接卡的下一步直达对应区块

背景：交接卡把「下一步做什么」放在最后一行，但此前只是一句文字；失败、闸门、待验收等状态的入口仍要去未决列表或页面区块里找。
接手人已经读到「重试失败的运行」「审阅证据并验收」时，下一步应该就在这句话旁边。

修改点：`client/src/ticket-detail.js` 新增 `handoffNextJump`，按与 `handoffNextStep` 相同的状态顺序给出页面区块：
答问 → `sa-answer`、闸门待决定 → `sa-ticket-gates`、中断/停止或失败 → `sa-ticket-runs`、待验收 → `sa-acceptance`；
不渲染区块的状态（执行中、可发布、已验收等）返回空。`TicketHandoffCard` 在有入口时于下一步后显示「去处理」文本链接，
点击走既有 `onJump`。发布等页头动作保持原处，不伪造页面没有的入口。`docs/pages.md`、`docs/handoff.md` 同步。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1398/562/2004）、`npm run types`、`npm run check:js`、
`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（530 条 0 失败，1 项 UAT 夹具跳过）全绿。新增断言覆盖：失败工单的下一步链接把跳转导航切到
「运行记录」；待验收工单的下一步链接切到「验收」。未启动真实 DSH 实例，UI 行为由固定夹具回归覆盖。

### 任务交接卡的原 Run 可直接打开

背景：C1 接手要求核对原 Run 与新 Run。交接卡已显示「上一次运行 <run>」，但只是一段文字；接手人仍要去运行记录里再找一遍原 Run。
卡片承诺「每条事实都带能追溯的来源」，原 Run 中断原因与前后关系正是接手前最常回看的对象。

修改点：`client/src/ticket-detail.js` 把 `TicketHandoffCard` 的「上一次运行」改成「上一次运行 + 可点的 Run ID」，点击走
既有 `onOpenRun`，与最近一次运行、运行记录里的上一轮入口一致；新增 `detail.handoffPrevRunLabel` 中英文 key，移除不再使用的
`detail.handoffPrevRun`。`scripts/render-check.mjs` 的失败工单夹具补 `previousRunId`，新增断言：卡片出现原 Run 按钮；点击后
面板记住的路由固定到该 `run`。`docs/pages.md`、`docs/handoff.md` 同步。

验证：`node scripts/build-client.mjs` 与 `--check`、`node scripts/check-keys.mjs`（1398/562/2004）、`npm run types`、`npm run check:js`、
`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`（12/12）、
`node scripts/render-check.mjs`（532 条 0 失败，1 项 UAT 夹具跳过）全绿。未启动真实 DSH 实例；原 Run 目标来自夹具中的
`run_demo_failed`，只验证页面链接与路由固定，不改动真实运行台账。

### 协作泳道使用完整目标任务并保留分组连续性

背景：总队列最近 50 行和历史观察会让目标漏单或显示旧责任者，未分配任务在成员视图消失。

修改点：Host 返回全部目标任务摘要及真实 Run、候选、阶段字段；客户端共享去重集合，阶段与成员分组保持相同任务，显示未分配/阶段待核对；成员顺序不虚构交接方向。650ms 可中断过渡使用本面板内临时副本层，保持卡宽并清理资源，支持动态 reduced-motion 与焦点恢复。

验证：新增 61 单超出队列窗口的回归，以及身份去重、错配回执、中断、焦点、降级与卸载测试。Ego 真实 Host 使用明确标识的三单布局夹具；独立逐帧审阅修复行边界裁切、宽度跳变和底部留白，多卡相互遮挡局部状态文字仍待打磨，未获动效 ship 结论。夹具不代表真实 Agent 协同。

### 目标工作区区分读取时间与最近有效推进，读取失败显式可见

背景：目标工作区只有「最后活动」和顶栏的「数据更新于」，用户看不出「面板多久没读到新东西」与「引擎多久没推进」的差别；`engine/status` 读取失败时失败信息只藏在顶栏 `title` 里，缓存数据看起来仍像最新的。

修改点：`client/src/shell.js` 的 `GlobalStatus` 在读取失败且仍有缓存时把顶栏改成 `读取失败 · 最后可信 HH:mm`（英文 `Read failed · last trusted`），保留「刷新状态」按钮与缓存内容。`client/src/cockpit.js` 的 `GoalSheet` 新增「读取于 HH:mm」，只在 `GET engine/goals` 返回新文档对象时前进（轮询心搏不算推进），与 Host 的 `lastActivityAt` 同行分列；目标签名（state、phase、lastActivityAt、progress、工单状态与节点）变化时显示 `状态已更新 · 刚刚`（`role=status` 常驻 live region，8 秒自清，切换目标不提示），不逐帧演出。中英字典同步，构建产物 `client/index.js` 重新生成。

验证：`scripts/render-check.mjs` 新增三条断言——失败顶栏文案与重试按钮、真实变更后出现「状态已更新」、目标行同时有「读取于」与「最后活动」。隔离实例（`DSH_HOME=/tmp/dsh-en-home`，状态 `/tmp/dsh-ui03-1214/state`，样本 G-000001）真实浏览器核实：中文 `读取于 11:48` / `状态已更新 · 刚刚`，英文 `Read 11:42` / `Updated · just now`；CDP 拦截 `*engine/status*` 等一个 30s 轮询后，中文 `读取失败 · 最后可信 11:49`、英文 `Read failed · last trusted 11:43`，两条都保留「刷新状态」且 `tabIndex=0`；390px 下 `scrollWidth == innerWidth == 390`，`prefers-reduced-motion: reduce` 下提示为静态文本。证据在 `verification/ui-ux-2026-12-14/stage03-*` 与 `stage03-live-evidence.json`（gitignore）。

### 目标工作区接入版本绑定人工审阅和持久回执

背景：旧人工 AC 弹窗没有传入 Host 已有的版本保护，提交失败也会关闭；窄详情区难以并读候选和决定。

修改点：需要你优先与会话筛选记忆、目标侧栏和宽工作区；人工审阅冻结修订/候选/请求 ID，换版保留理由并清除旧确认，成功显示服务端 verification 回执。结果未知先查台账，重复提交沿用同一请求内容。台账未核实或候选未确认时禁用决定，保留服务端共享本机身份语义。宿主主题颜色始终映射 token，修复手动深色不跟随系统的问题；抽屉键盘与宿主弹层互不干扰。

验证：专项 Host/API 63 项、目标/任务/动效 65 项通过；最终完整 gates 14/14（216.0 秒）、Host 1809/1809、发布工具 12/12，渲染夹具跳过 1 项 UAT。隔离 DSH + Ego 已核实真实候选换版和持久回执；无 Desktop 安装或业务 UAT。

### 默认验证工作流增加绑定证据快照的显式签收

背景：validation-only 的候选确认与逐 AC 检查已接通，但最后的人工 accept 没有专用写入口，操作者无法明确签收本次验证报告。

修改点：新增 workflow.accept 与「签收验证报告」按钮/确认弹窗。签收固定契约、候选和不可变证据集合摘要，核对上游全部成功、当前逐 AC 结论、工件可读性及当前硬规则；落账前再次比较快照，变化返回 409。同请求内容幂等，换内容拒绝；失败保留核对说明。签收保存人员、说明、决定引用，完成报告终点并同步目标 done，不宣告合并或部署。普通归档语义不变。写入的签收意图若因并发变化未能生效，不作为当前签收；当前生效事实由台账 signature 与 accept 节点的决定引用证明。

验证：服务回归覆盖旧候选/快照、工件丢失、落账期间新增观察、重复请求及换内容；渲染回归覆盖按钮与准确提交。隔离 DSH 0.2.3-alpha.2 + ego-browser 验证旧证据 409 且说明保留、真实按钮签收成功、同请求重放、目标 done、报告终点及 0 模型调用。签收后完成条件文案修正由单元覆盖，未另重启实测。最终 gates 14/14、Host 1199/1199、发布工具 12/12，渲染夹具 1 项 UAT 跳过；这不是业务 UAT 或 Desktop 安装验收。

### 发布流程：变更碎片与发布时定版（下一个版本从 1.6.0 起）

**背景**：每次改动都升一个 patch 并往 CHANGELOG 顶部加节，1.5.x 一个 minor 累积了 341 个版本（单日 114–121 个），
版本号退化成提交计数器，CHANGELOG 膨胀到 8400 行；并行分支还经常在版本号与 CHANGELOG 顶部冲突。

**修改点**
- 新增 `changelog.d/`：每个改动只写一个碎片（frontmatter `type`/`title` + 背景/修改点/验证），不升版本、不改 CHANGELOG。
- 新增 `scripts/release.mjs` 与 `scripts/release-lib.mjs`：发布时聚合碎片、按最高类型定版（breaking→major、feat→minor、
  其余→patch）、同步 `package.json`/`package-lock.json`、删除碎片并跑 gates；任一步失败会恢复全部文件。
- `scripts/check-docs.mjs` 改为要求 `package.json` 版本等于 CHANGELOG 最新发布节，并校验碎片格式；`release/*` 分支
  不允许残留未聚合碎片。`npm run gates` 与 `ci.yml` 增加 release 工具测试。
- 1.x 旧历史按 minor 归档到 `docs/changelog/`；本次改动本身也以碎片记录，下个发布由 `release.mjs` 聚合为 1.6.0。
- 提交信息改为 `fix(<工单号或模块>): …` / `feat(...)`，不再带版本号。

**验证**：`node --test scripts/release.test.mjs` 12/12；`npm run gates` 14/14（181.2 秒，Host 1158/1158）；
`node scripts/check-docs.mjs` 通过（CHANGELOG 最新发布节 1.5.340，1 个待发布碎片）。

### 无人值守到合并：worker 瞬态失败自动续跑，检查全绿后自动合并 PR

背景：执行器此前只能自动走到 `pr-ready`。worker 超时/崩溃一律落 `failed`，要人点重跑；`pr-ready` 即使检查全绿也
要求人工合并，而且人工先合并的 PR 会被判成「只认开放中的 PR」一直等。一条工单无法从目标自己走到合入 `develop`。

修改点：`lib/live/executor.js` 把 `timeout`/`worker_failed` 判为可重试（`executor.autoRetry` 开关、`autoRetryMax`
预算），失败时在工单上记 `autoRetry` 并保留 worktree；重跑以 `resumeFrom` 续同一 worker 会话，显式人工重跑清空预算。
`lib/live/engine.js` 的 `autoExecute` 透传 `resumeFrom`，新增 `retryTick`：每 15s 扫描可重试工单、派发即消耗预算、
用尽落 `failed`，派发重入由 `retryPending` 挡住。`lib/live/github.js` 的 `request` 支持写方法，新增
`mergePullRequest`（PUT 带 `sha`，head 变了就拒绝）。`lib/live/workflow-run.js` 的 `pr-ready` 遇 `merged` PR 直接
收口，`executor.allowMerge` 全开时在检查全绿后合并刚核对过的 head，失败退回外部等待不伪造端点。
`lib/live/config.js` 与 `lib/live/live-json.js` 增加 `executor.autoRetry`（默认 false）与 `executor.autoRetryMax`
（默认 2，0–6）。另外 GitHub 仓库此前用 GitLab 客户端开 MR：`PRIVATE-TOKEN` 打到 api.github.com 未鉴权，
真实实测里 push 成功后卡在 GitHub 限流。`lib/live/github.js` 新增 `createPullRequest`（POST，422「已存在」可被
既有 adopt 逻辑接住），`lib/live/executor.js` 新增 `mergeRequestClientOf` 按宿主选择客户端，两处开 MR 的站点都走它。原先没有工作流节点的普通工单
（面板自开发就是这种）在 `mr-open` 只能等人点合并，自动验证循环永远收不了尾：`verifyTicket` 的 GitHub 分支现在在
`executor.allowMerge` 打开时，用 `mergePullRequest` 合并它核对过的那一个 commit（head 动了记 `autoMerge.state=stale`
不再动它；分支保护未过则记 `autoMerge.state=failed` 下一个 tick 重试），合并成功直接落 `merged`。合并前必须
先确认该提交的 CI：没有配置必需检查清单时，GitHub 报回来的每个检查都是 requirement，**没有检查结果也算没把握**，
记 `autoMerge.state=pending` 等人/等 CI，绝不抢在检查前面合并（`lib/live/ci.js` 新增 `allReportedChecksPass`）。
被人关掉没合并的 PR 记 `autoMerge.state=blocked`（reason `policy`），工单落 `closed`，不再无声等待。合并返回冲突时记
`autoMerge.state=failed` 且 `reason=conflict`，面板走冲突修复路径而不是把 405 当瞬时错误重试。

验证：`node --test lib/live/*.test.js` 1849/1849 pass（本轮新增 13 例；新增覆盖：超时→可重试且工单回 `ready`、预算用尽→`failed`、retryTick 续跑与派发重入、合并成功/合并失败/PR 已合并三种收口、GitHub 仓库发布时经 GitHub API 开 PR、createPullRequest 的请求形态、allowMerge 下普通 GitHub 工单在验证时合并、分支保护拒绝时留 mr-open、CI 未绿时不合并、PR 被关记 blocked、合并冲突记 conflict、repairTick 预算与派发重入、冲突工单停车为 merge-blocked）；`node --check index.js`、`node scripts/build-client.mjs --check`（32 modules 最新）、`node scripts/check-keys.mjs`（1456/581/2080）、`npm run types`、`npm run check:js`、`node scripts/render-check.mjs`（exit 0，唯一 SKIPPED 为改动前基线即有的 UAT 跳过）均通过。冲突自动修复：GitHub 自动合并遇 405 冲突时工单落 `merge-blocked`（与 GitLab 同口径），`repairTick` 每 15s 把冲突工单
交给现有合并修复流程（rebase → 冲突则在新基线上重建 worker → force-push），每条工单最多自动修 2 次（`AUTO_REPAIR_LIMIT`），
修完由验证循环重新合并；目标工作流的 `pr-ready` 冲突同样记账并停到 `merge-blocked`。GitHub 仓库的令牌复用仓库卡片同一入口
（`gitlab.tokenFile` → `repoTokens[repo.id]`），文档已改成「仓库令牌（GitLab/GitHub 通用）」。

真实实测（独立 profile + 独立 state）：执行器自建 PR #179、CI 未绿时 `autoMerge` 停在 `pending`、全绿后自动合并进 develop；
worker 崩溃自动重试（首次 `worker_failed` → `autoRetry.attempts=1` → 第二次成功）后经 PR #182 自动合入 develop。实测期间临时写进
`docs/handoff.md`/`docs/quickstart.md` 的记录行已在本分支清理。冲突自动修复同样过了真机：独立临时仓库并发两张工单改同一文件，
A 先经 PR #1 自动合入 develop；B 的 PR #2 触发 GitHub 405 冲突 → 工单落 `merge-blocked`、`autoRepair.attempts=1`，
15s 内修复轮次把 B 分支重做到 A 的合并提交 6a2e5fb 之上（分支头 df49b17）force-push，随后自动合入（merge 提交 51f9e00）。

### 目标投影与驾驶舱显示可靠的 24 小时停滞提示

背景：Host 已按最后有效推进判定 24 小时停滞，但只用于群通知；`GET engine/goals` 投影没有该标志，目标行与详情也不显示停滞，操作者只能从「最后活动」自己猜。

修改点：`lib/live/goals.js` 的 `project()` 增加只读 `stall: {active, stage, since}`——资格仅 `state=active` 且未停止，时钟取最后一条活动/`updatedAt`（未知或未来不报），恰好 24 小时算停滞，阶段取工作流第一个未成功节点的 `lifecycleStage`、否则 `goal.phase`；每次读取重算，不读写 `lastReportAt`/`lastStallKey`，不写 `goals.json`、不发消息，投影里不放随墙钟变化的数字。`client/src/cockpit.js` 在目标行状态格与详情头部（「最后活动」旁）中英显示停滞时长与阶段/轮次，行用 `aria-describedby` 暴露给读屏；旧 Host 无 `stall` 或 `active=false` 时不显示，客户端不自行判 24h。构建产物 `client/index.js` 与 `.map` 同步。

验证：新增 `lib/live/ui03.test.js` 16 项（AC-UI03-01）覆盖边界、状态资格、未知/未来时间、工作流阶段、通知节流独立、恢复清除、只读与 30 秒轮询稳定；`scripts/render-check.mjs` 新增 AC-UI03-02/AC-UI03-03 真实 DOM 断言（中英行/详情、`aria-describedby`、复读保留、旧 Host、恢复清除、台账读取失败独立、无重复标记），使用自带 fixture 全量 584 项通过并输出 `PASS AC-UI03-02`/`PASS AC-UI03-03`。

### 验收台账失败回滚与并发重试不再提前确认未落盘结果

背景：delivered 或人工验收写失败后，内存提前展示成功；markAcceptanceDelivered 重试在队列外看见 delivered 就返回，磁盘仍 verifying。在途写入也可能被另一个请求当作已提交。

修改点：save/update 共用事务回滚和实际落盘核对，成功丢回执保留事实，不可核对时阻止本实例写入。重载进入同一队列，阻塞时不重建原件。验收 get/all 在事务期间读取此前已提交快照；交付幂等判断移入事务，健康重复不写盘，失败后的排队请求实际完成落盘。

验证：验收/根状态/其它存储/备份定向 52/52，含实际 Engine 交付与人工决定、EISDIR、原引用恢复、成功丢回执、三类未知状态恢复、在途重载、并发失败重试和已提交读快照。丢回执正确语义原本存在，作为回归保留。完整 gates 见开发交接；无真实业务验收、消息或模型调用，不宣称修复调用方保存前的任意外部引用修改及跨实例写入。

### 自动派单批次停止后不借重载继续下一张工单

背景：自动派单等待首张工单执行时停止并重载同一个 Engine，旧批次随后会把下一张工单交给新生命周期的执行器；单张执行器的入口检查不能区分这个旧批次。

修改点：批次入口捕获生命周期，派每张工单前核对原令牌；停止状态不开始新批次，旧批次也不能跨重载继续。已经执行的当前工单仍按实际返回结果记入该调用的返回值，新生命周期可以显式开始新批次。

验证：5 项实际 Engine + 假执行器反例修复前全失败，覆盖初始停止、首张成功/失败，以及 stop 与 stop/load。真实 worker、模型、合并和消息均 0；最终门禁见开发交接。

### CI 自动合并前核对当前授权与工单身份，事务内只更新 CI 字段

背景：等待流水线结果时撤销 allowMerge、更换配置或关闭/更换工单，旧观察仍能采用旧授权合并；旧工单副本还会覆盖操作者修改，Root 保存失败后预先改动的状态无法回滚。

修改点：平台读取后、合并前和 Root 队列内重新核对仓库来源、凭据与工单 MR/head。allowMerge 撤销后只更新只读 CI；来源变化或工单关闭/更换则退出。只在 Root 事务内更新 CI 所有字段，保留标题、自动化设置和操作者链接；stale-head 分支使用相同的写入边界。已开始合并后撤权仍记录实际结果，来源变更则返回实际合并事实而不覆盖新对象。

验证：初始 16 项中 15 项修复前失败；新增实际 Engine 专项共 25 项，覆盖授权/来源/身份变化、排队期间变更、部署读取、元数据保留、保存失败回滚与丢失确认后重读。仅假 GitLab/UAT，真实合并、消息、模型均 0；最终门禁结果见开发交接。不宣称已实现所有未知外部结果的持久化或真实业务 UAT。

### CI 刷新和自动合并不恢复旧生命周期写权

背景：CI 刷新等待 jobs 期间 stop/load 后，旧回调仍调用合并 API 并重写新 Root；部署查询和 UAT 探测也继续采用旧结果。

修改点：刷新入口捕获执行生命周期，平台读取、合并响应、部署查询、健康探测及 Root 队列内核对原令牌。未开始的新阶段停止推进；已开始合并的迟到成功保留实际 merged/requested 结果，迟到错误保留 unknown，不回滚已发生动作或覆盖新 Root。旧读取失败也按停止退出，不写新实例错误。

验证：新增 10 项实际 Engine 专项修复前全部失败；修复后执行器/专项 214/214、checkJs 通过，包含新生命周期可正常刷新，以及新查询采用远端已合并事实而不再次调用合并。临时目录和假 GitLab/UAT，真实合并、消息、模型均 0；完整门禁结果见开发交接。此批不宣称已覆盖设置撤权、同生命周期对象更换或全部外部结果持久化协议。

### 停止后拒绝根状态、验收与收件箱中的未提交事务

背景：三类台账停止后只跳过写盘，排队动作仍改变内存并返回成功；异步验收决定甚至显示 accepted，磁盘仍是 verifying。

修改点：在队列准入、异步变更结束及临时文件落盘后检查关闭状态。未开始的动作不调用变更函数，进行中的事务按现有回滚机制保留原引用，拒绝假成功；事件轮询遇到停机持久化拒绝时返回停止并保持消息未确认。

验证：三类存储共 9 项停止测试，修复前 9 项均失败；覆盖排队、异步等待、新实例历史保留、直接写入拒绝。实际 Engine 的停止/重启与事件不确认回归已通过，最终全量闸门结果见交接文档。无真实模型、外部消息或业务 UAT。

### 损坏台账备份失败时保留原件且不覆盖已有备份

背景：八类台账的损坏恢复吞掉备份错误，随后覆盖或删除唯一损坏原件；同名备份也可被后续恢复覆盖，丢失核对历史。

修改点：统一使用独占创建、同步文件与目录的备份方法，成功后才重建。备份复制、同步失败或已有同名备份会向调用方报错并保留原件，覆盖目标索引、工作流、引擎状态、验收、运行、待办、通知和原始信号八类存储。原有缺件初始化及成功备份后重建语义保持兼容。

验证：八类存储各覆盖目标为目录、已有备份文件、正常备份；修复前 16 个故障子项均失败，修复后 24 个子项通过。备份矩阵及 durable 合计 27/27，含非 UTF-8 原始字节与 0600 权限核对。完整 gates 见开发交接；未进行真实业务 UAT、消息发送或断电试验。

### 同一引擎重新加载不恢复停止前目标动作的写权

背景：Engine.load 提前重开根状态并清除 disposed，让 stop 前仍在异步等待的根状态或目标事务继续写盘，旧 cursor/next=42 在重启后成功落盘。

修改点：LiveState 只在自己的载入队列内重开，旧事务先按关闭状态拒绝。目标服务为写入动作捕获生命周期令牌，stop 时失效；根事务、工作流接管、载入与笔记动作在异步边界后核对原令牌，新生命周期仍可正常工作。

验证：实际 Engine 的两个初始反例修复前均失败，新增 4 项专项通过，覆盖根状态、目标根索引、工作流缓存/所有权与笔记；恢复后新动作可以写入 99 或新笔记。首轮含停机与持久化结果定向 21/21、checkJs 通过。完整 gates 数字见交接文档；不宣称覆盖所有旧执行器、轮询或通知回调。

### 旧执行动作不会因引擎重新加载而继续闸门或交付

背景：同一 Engine stop 后 load 清掉 disposed，迟到 worker 仍继续依赖引导和三个闸门，并重写旧 Run 为 gates-passed。提交前检查、推送前读取和 MR 查询的异步间隙也能恢复旧动作。

修改点：Engine 停止使执行生命周期令牌失效。执行、闸门续接、检查点恢复和发布动作捕获原令牌，记录器、证据与停止请求清理核对该生命周期；闸门逐段、提交前检查、推送持久化后与 MR 查询后再次核对。旧动作保留本地返回的实际执行事实，不覆盖重载后的历史、不清除新停止请求，也不因跳过旧持久化而启动新的外部动作。

验证：新增 5 项实际 Engine 回归，迟到 worker、在途实际闸门、commit/push/MR 异步预检均覆盖，执行器定向 204/204、checkJs 通过。预检三个初始反例均失败，迟到 worker 初始继续 4 条命令（1 次依赖引导、3 个闸门），修复后为 0。推送及 MR 均使用本地假客户端，真实外部消息/推送/模型为 0；完整 gates 见交接。尚未宣称覆盖旧轮询与通知泵，亦不宣称能撤销已开始的外部操作。

### 签收回执须能核对决定原件和固定摘要

背景：台账 acceptance 摘要被直接当作签名；决定原件缺失或被改写时，列表和终点仍显示已签收，重复请求也可能成功返回被改写的记录。

修改点：核对原件固定摘要、人员/时间/候选绑定、完成节点及契约证据快照。缺件或不一致时签名不支持当前结论，保留历史终点并显示待核对和恢复提示，拒绝成功重放；恢复原件后重新读取可恢复核对状态。长候选与警示标签在窄屏换行，避免标题和哈希被挤成竖排。

验证：helper/goals 定向 121/121（含子测试），覆盖缺件、解析错误、原件篡改、元数据/节点/证据快照漂移及实际磁盘回执重放。真实隔离 DSH 移走原件后 API signature=null，宽屏及 390 深色显示待核对，恢复后重新识别原签收；模型调用 0。最终门禁与界面收尾见开发交接。

### 自动 PR 对没有新增提交的分支成功跳过

背景为空 feature 分支与 develop 同步后触发自动建 PR，GitHub 返回 No commits between，造成 open-pr 检查失败。

修改在创建前查询来源分支相对目标分支的新增提交数，零新增提交成功跳过，比较和创建的实际失败继续报错。保留现有 feature/fix/docs/chore 到 develop、release/hotfix 到 main 的映射与已有 PR 处理，工作流运行对应桥接回归检查，交付说明同步此行为。

验证涵盖空分支、有提交、已有 PR、比较失败、创建失败、release/hotfix 目标，共 6 项针对性回归，修复前 3 失败/3 通过，修复后 6/6。真实远端空分支执行只读比较后成功跳过。完整 gates 14/14、Host 1804/1804、发布工具 12/12 通过，渲染夹具跳过 1 项 UAT。修复后 Actions 按精确提交核对。

### 将工单审阅和接手绑定到原始运行

背景：C1 首交需要在目标内核对精确候选和 Run。指定运行或候选缺失时，旧差异查询可能返回当前工作树或其它轮次。

修改点：精确差异查询核对 Run 与候选身份。工作流验证可打开有来源的同候选 Run。接手提交携带页面看到的 Run 身份并关联前后两轮。未知退出的原运行保留待核对状态。

验证：仓库门禁 14/14，Host 1159/1159。随后复跑差异、接手、路由与闸门证据相关定向用例 11/11。用真实 Codex 工单验证确认停机和同后端接手，独立候选检出 3 项差异检查通过。隔离 DSH 和 Chrome 重新打开工单并审阅指定候选，实际发布到隔离 Git 仓库，远端分支树与复核候选一致。首交试点的 GitHub 终点、工作流预算与真人签收仍需各自取证。

### 保留 C1 工单接手、候选复核与 Codex 用量

**背景**：真实 C1 试点中，停止或闸门暂停可能让工作流另派工单，重试闸门可能直接尝试交付，Codex 用量没有进入额度台账。

**修改点**：停止、待核对及闸门暂停持续绑定原工单。工作流闸门重试在同一工单下另记 Run，保留原差异和失败证据，新候选停在待复核。Codex 从完成事件读取 token，按运行尝试一次性结算。退出未经确认的运行保留原记录与额度占用。

**验证**：覆盖原工单保留、不可核对的退出、闸门重试候选挂起、精确运行关联及 token 重复结算的定向回归。此前仓库门禁 14/14，Host 1162/1162，发布工具 12/12。真实 Codex 需求 Run 的 825053 tokens 已入账；额度恢复后同一实施工单完成原 Run 退出、同后端接手、重试候选挂起和独立复核，交付 PR #168。停止 Run 未报告的用量仍标明未知，完整 C1 状态见交接。

### 驾驶舱目标表的负责人与底栏提示走 i18n

背景：目标表把「你」和底栏入口提示写成中文常量，英文界面仍显示中文；`ck2.updatedAt`、`ck2.reading` 两个键定义后未被使用。

修改点：`client/src/cockpit.js` 的 `ownerOf` 接收 `t`，需要你时读 `ck2.you`；底栏提示改用新键 `ck2.railNote`（中英各一条），
移除未使用的两个键。合并 `develop` 时同步重建 `client/index.js` 产物。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（1412/562/2023）、
`npm run types`、`npm run check:js`、`node --test lib/live/*.test.js`（1166/1166）、`node --test scripts/release.test.mjs`
（12/12）、`node scripts/render-check.mjs`（536 条 0 失败，1 项 UAT 夹具跳过）全绿。未启动真实 DSH 实例。

### 目标表按自身可用宽度收缩列数

背景：宽屏打开详情后，目标表仅余约 600px，却仍按整个面板宽度保留六列，目标标题被挤至约 10px。

修改点：目标表使用命名容器，按实际表宽切换六列、四列或目标加状态两列；详情窄屏堆叠保持全宽，AC 进度条可收缩且计数不竖排。

验证：渲染闸门固定表自身容器与两级隐藏规则，实际浏览器列宽及深浅色/窄屏复验另见开发交接。保持原有目标表与右侧详情的信息架构。

### 候选确认绑定旧页面上下文并阻止迟到覆盖

背景：首次确认不升修订，旧未绑定页面仅检查 revision 无法识别候选已变；准入后延迟的请求可覆盖较新契约。另一个异步 load 还可在持久写入等待期间替换内存状态，造成修改丢失。

修改点：面板发送打开弹窗时的 expectedRevision 与 expectedTarget（包括尚未绑定的空字符串）；服务端按前一候选拒绝旧页面，并在持久写入前再次比较准确契约快照。台账 reload 与已有写入共享串行队列，避免读取覆盖待落盘修改。缺绑定字段的旧 API 调用保持兼容，已拒绝的确认意图不能替代契约 confirmationRef。

验证：三个真实 GoalStore 落盘反例先失败，覆盖首次绑定同修订、准入后交错确认及读取/写入竞争；独立探针旧实现由迟到候选获胜。定向、实际 UI 与最终门禁见开发交接。

### 当前 AC 结论只使用当前验证尝试的证据

背景：AC 已按最新尝试判定结果，但证据检查仍汇总同版本的全部历史尝试。旧通过记录的缺失引用或已清理工件会让新尝试的完整通过降为证据不足，也会把旧引用展示成新结论依据。

修改点：通过结论的引用、缺件及可读性检查均限定在当前选中的尝试；历史记录仍保留。当前尝试自身任一工件不可读时继续阻止通过。

验证：verification 与 gate-evidence 15/15，通过旧空引用、旧不可读工件、新完整尝试及当前尝试缺件反例。集成 gates 14/14、Host 1183/1183、发布工具 12/12，渲染夹具 1 项 UAT 跳过；本项不修改尝试排序，不代表真实 UAT。

### 手动刷新同时更新当前页面与头部状态

背景：头部“刷新状态”只刷新全局状态，目标表及验证内容仍等下一次 30 秒轮询，旧页面被拒后难以及时重新审阅。

修改点：每个面板实例登记仍挂载的只读资源，桌面按钮与移动菜单统一刷新这些资源；资源卸载即移除，多个面板实例互不影响。保持原轮询间隔，单项读取失败不阻止其它读取。

验证：渲染反例验证目标内容与头部均立即更新，实例隔离/资源卸载与实际浏览器复验另见开发交接。此操作只重读状态，不重试写动作或代替人工决定。

### 部署记录保存 Job 身份与完成时间，不将截断结果视为成功

背景：部署记录只保存 Job 名称，无法区分同流水线的部署重试；每次轮询还会推进 at，终检可能把轮询时间当作新的部署边界。截断的 Job 列表也可能凭可见的一条成功记录宣告部署。

修改点：GitLab Job 映射保留 startedAt/finishedAt；部署记录保存 Job id 和平台完成时间 completedAt。同 Job、状态、版本和环境的后续轮询保留首次观察 at，并另记 checkedAt；新 Job 产生新观察。Job 列表截断保持 deploy-pending/jobs-incomplete，不探测 UAT、不宣告部署完成。没有平台完成时间时不捏造 completedAt。

验证：GitLab 与 executor 定向全量测试 221/221 通过；覆盖轮询、同流水线 Job 重试、平台时间映射及截断列表拒绝。集成 gates 14/14、Host 1183/1183、发布工具 12/12，渲染夹具 1 项 UAT 跳过；不代表真实 GitLab 部署或 C3 UAT 已验证。

### 部署身份未知的定向派单在预算记账前拒绝

背景：部署批次预检原先在 planIntention 之后，虽未启动模型，仍可能为未建出的工单占用 tickets 预算。

修改点：把定向复验的部署身份预检提前到计划与预算预留之前；未知批次不新增工单计数、worker 计数、预留或派发意图，保留等待核对原因。

验证：定向断言核对拒绝前后的 tickets、agentRuns、reservations、intentions 完全一致；gates 14/14、Host 1198/1198、发布工具 12/12 通过，渲染夹具 1 项 UAT 跳过。本项未调用真实模型。

### 风险例外只覆盖实际审阅的失败，新失败须重新决定

背景：同一 AC、契约和候选上的旧例外会自动覆盖后续新失败；旧页面也可能把决定落到并未审阅的新结果上。

修改点：有效失败投影提供 failureDigest 与 attempt；面板打开决定时固定契约、候选和失败摘要，提交 expectedRevision/expectedTarget/expectedFailureDigest。服务端只接受仍匹配当前有效失败的决定，记录实际失败摘要。新失败或同尝试新增观察使旧例外失效，历史例外保留；缺失败绑定的旧例外须重新审阅，不推算绑定。已收口目标、规格漂移、非失败和硬规则继续拒绝。

验证：verification 11/11 与 API M12 定向测试 1/1 通过，覆盖实际例外落账、同版本新失败、旧决定 409、缺摘要 409 和新决定成功；界面断言覆盖准确失败摘要与契约/候选提交。全量 gates 14/14、Host 1183/1183、发布工具 12/12，渲染夹具 1 项 UAT 跳过。独立 DSH 0.2.3-alpha.2 + ego-browser 走通旧弹窗拒绝且不落账、刷新后准确接受、下一份失败不继承例外，模型运行 0，实例已关闭；证据见本轮交接。未作真实 UAT 或外部交付。

### 人工发现处理原件缺失时不得支持归并和终检

背景：人工处理元数据仍标 verified 时，即使决定文件丢失，发现计数与终检都可能继续通过。

修改点：核对原件固定摘要、人员/说明、发现与契约快照。无法核对的处理保留历史状态，当前投影显示待处理及恢复说明，归并和终检等待人工；恢复原件可重新核对，也可实际重新审阅后以新请求记录新的决定，不能用原请求补造旧文件。

验证：旧实现的投影与终检反例先失败；实际文件缺失/篡改、原请求拒绝、新决定重新审阅及健康原件继续推进均有回归。最终门禁与隔离界面复验见开发交接。本项只约束人工处理依据，不扩大真实 UAT 或 C3 放行范围。

### 发现处理绑定观察快照，拒绝旧决定关闭新问题

背景：发现的稳定 id 跨观察复用，旧弹窗可关闭后来的观察；同一请求换说明仍被当作重放，写入期间的新观察也会被旧对象覆盖。

修改点：发现投影提供观察与契约摘要，人工处理要求 expectedFindingDigest，面板同时提交打开时的修订、候选与请求标识。不同版本的观察需先重新观察；落地前再次核对快照并原子恢复相关等待节点。同请求只重放同内容、同观察及可核对的原件，并发重复只应用一次；新观察与迟到意图不能互相覆盖。

验证：旧实现的换内容重放与旧观察处理反例先失败；findings/goals 定向覆盖源重放、观察复发、写入期间新观察、并发同请求、缺摘要、旧修订/跨候选和原件篡改。完整门禁与隔离界面/API 复验见开发交接。缺少观察摘要的旧 API 调用须先读取当前发现，历史数据不补造新观察。

### 发现按持久报告来源去重，旧报告重放不再重复计数

背景：收敛发现只记住最近一次报告，A、B、A 顺序重放时会把 A 再计一次，并可能推翻后续处理结论。

修改点：每条发现保存控制器提供的观察来源、目标版本、入账时间、摘要和证据引用。跨报告和台账重载后重放已知来源不改变计数、状态、版本或最后观察时间；新来源仍可重开原发现。同一报告的重复现象只计一次。旧台账保留最近已知来源，无法恢复过去未保存的来源，不推算历史计数。

验证：findings 与 workflow-run 定向测试 55/55 通过；包含 WorkflowStore 落盘重载的 A/B/A、旧台账兼容、复发与控制器来源断言。全量 gates 14/14、Host 1169/1169、发布工具 12/12 通过；渲染夹具保留 1 项 UAT 跳过。本项为本地基础修复，不表示 C3 真实部署或 UAT 通过。

### 全范围验证绑定部署批次，换批次后重开复验

背景：相同构建重新部署后，原 full-verify 成功仍可能被终检沿用；验证命令期间换批次也没有核对。等待程序节点的自动重查还可能越过已重开的上游复验。

修改点：以版本、环境和可核对的部署发生记录计算稳定批次键，接受部署 ID、流水线/Job 或平台完成记录，不使用轮询时间或 URL。定向复验派发前固定批次，未知时不派发；结果沿用控制器快照。full-verify 开始前核对定向复验批次，命令返回后和证据写入前再次核对，结果和逐 AC 程序记录保留 deploymentKey。终检拒绝不匹配批次的全范围结果并重开定向/全范围复验，旧记录保留；旧定向尝试在飞或退出未知时保留引用与占用，先请求停止或等待核对，不新建尝试。等待节点重查先检查全部依赖成功。仅人工 AC 的全范围节点也保留批次键。

验证：本轮 deployment/workflow-run 定向测试覆盖同构建重部署、命令期间及定向后换批次、缺身份不执行、派单快照及结果保留、复验未完成不提前重跑与纯人工范围；另用真实本地子进程验证预期部署环境变量、结构化结果和证据落盘。整合 gates 14/14、Host 1197/1197、发布工具 12/12 通过，渲染夹具 1 项 UAT 跳过。该增量保护定向/全范围程序链，不宣告 C3 放行；人工/外部观察的完整批次绑定、面板失效呈现和真实换部署验收仍待完成。

### 部署后全范围验证拒绝失败命令和不完整结果

背景：fullVerify 没有核对命令退出码与超时状态；重复 AC 会被 Map 覆盖，未声明结果会被忽略，后续条款缺失或无效时还会留下先前写入的通过证据。

修改点：命令正常退出且未超时、未停止才校验报告。重复、未声明、缺失和无效条款拒绝整份报告，全部条款通过契约校验后再写验证记录；失败命令不会产生通过证据。命令未正常完成按环境问题等待处理，明确的有效失败断言仍沿用代码缺陷路径。

验证：定向测试覆盖非零退出、超时、停止、未知退出，以及重复、未声明、无效和缺失 AC；完整 workflow-run 测试 56/56（含子测试）。全量 gates 14/14、Host 1180/1180、发布工具 12/12；渲染夹具 1 项 UAT 跳过。属于本地控制器回归，不表示真实 UAT 已通过。

### 面板规格动作和手工建单核对原生命周期与材料

背景：规格读取、目标停止/收口或消息确认等待后，旧面板请求继续发消息、创建工单或续写新生命周期；人工建单在 Root 入口排队期间也未重新核对仓库。

修改点：面板外层续接绑定原 Engine 生命周期；规格问询/催办/起草固定目标与仓库材料，返回后复核，目标停止或范围/仓库变化返回冲突。已知发送成功仍保留 sent 事实，旧确认不写新通知标记；手工建单在 Root 内检查原生命周期及仓库快照，拒绝停用或替换后入账。

验证：25 项修复前 23 失败/2 正常控制通过，修复后 25/25，Node 22 专项 25/25，checkJs 通过；首轮既有目标/执行器回归 297/297 含初始 21 项，最终全量覆盖新增 4 项。纯替身通道及临时状态，不宣称真实发送 unknown 协议或所有工作流内部续接已验收。

### 群目标命令和子工单停止循环不借重载后的写者继续

背景：目标命令在草案、停止或版本绑定读取等待后仍回复并继续修改，子工单停止循环也会借重载后的 Root/GoalStore 写者停止后续任务。

修改点：入口捕获原 Engine 生命周期，迟到回复与通知命令续接被挡住；目标停止、版本绑定、草案纠偏后续写入前检查原生命周期。子工单循环逐次核对，保留已经提交的停止事实，不跨重载继续停止第二张工单或追加新生命周期活动。

验证：12 项专项修复前 10 失败/2 正常控制通过，修复后 12/12；含目标、来源和预览回归 123/123，checkJs 通过。stop 与 stop/load 均逐字节核对 Root/Goals，正常新命令与同生命周期子工单停止仍工作。真实 worker 退出/消息 unknown 协议不在本专项声明范围。

### 旧目标短命令只作用于当前来源群的唯一目标

背景：停、AC 判定、纠偏和收到会从全局选择活跃目标，开和草案纠偏还会取其它群最后草案。

修改点：取消全局及默认仓库兜底，目标与草案必须绑定当前群；多个匹配目标或停止目标提示面板指定。显式仓库仅在本群消歧，未绑定群的面板目标不被群命令借用。

验证：27 项合成持久状态回归覆盖跨群、无绑定、歧义、显式仓库不匹配以及同群正常开停、AC、纠偏、收到和恢复；修复前后与全量结果见交接。真实 Octo/完整协同决定不在本专项验收范围。

### 目标序号回退时不得复用或覆盖保留的台账身份

背景：目标总索引序号回退、损坏或丢失后，新目标可能复用旧编号，重新初始化旧台账并清空候选；旧确认卡也可能删除更新的草案。

修改点：在现有目标记录和保留工作流目录的编号高水位之后分配新身份，损坏或未完成目录也保留编号。初始化以独占创建目录取得新身份，拒绝覆盖预加载后出现的目录。初始化失败撤销新目标并恢复被消费的草案；较新的同会话草案不会被旧卡删除或回滚覆盖。

验证：序号回退、总索引损坏/缺失及目录竞争反例先失败后通过，原候选、所有权和原件保持字节不变；覆盖旧目标、残留目录、新草案竞争与失败重试。最终门禁和隔离 HTTP 数字见开发交接。总索引的历史内容仍须从备份核对恢复，本项保留现存身份，不扩大 C2 放行。

### 目标读取按当前宿主会话授权

**背景**：仅检查宿主登录会让仍有效的旧会话继续读取已收紧权限的目标。

**修改点**：新增宿主管理的目标读取允许列表，按真实 Peer 检查目标及关联工单、运行、差异和证据。请求、异步派发和响应前重查权限；有不可读目标时拒绝跨目标汇总。策略损坏、缺失 Peer 和失效 Peer 拒绝访问。未配置文件沿用宿主认证。

**验证**：新增真实入口回归；隔离宿主复用 C1 真实目标与工单，浏览器 v1 与 API v2 登录分别在撤权前读取成功，撤权后同一有效会话的旧链接被拒绝，另一个有效但未授权的会话也被拒绝。详细结果见交接与本轮 verification。

### 重复停止补齐被重载打断的子工单停止

背景：父目标停止已提交但子工单请求被重载打断后，重新停止因父目标 stopped 而跳过未完成子项。

修改点：面板每次停止都核对子工单；群入口只在来源匹配且唯一时允许已停止目标补偿。已有在飞停止请求不重复留账；排队子工单按现行停止路径确认，跨群与歧义仍不选目标。

验证：6 项复现为 3 失败/3 控制通过，修复后含目标/来源/生命周期回归 130/130，Node 22 新专项 6/6，checkJs 通过。保留首个停止确认和已有目标/子工单活动；不声称真实进程退出或未知外部结果已核实。最终与回执读取边界统一全量核对。

### 重启后恢复已完成、停止和排队目标的证据投影

背景：历史目标不参与执行 tick，重启后其验证投影缓存为空，列表将已签收的 1/1 显示为 0/1；打开验证台账才恢复。

修改点：启动从已加载台账恢复只读投影，新目标建账后立即发布；已完成、停止和排队目标继续核对证据可读性，不启动执行、不申请写入代际、不回写求值结果。历史签收与当前证据可读性分别如实显示。

验证：真实隔离宿主复现重启前后列表差异；新增测试先失败，再验证自动恢复、工件消失后更新、读取期间原台账字节完全不变及 writer generation 保持未申请。完整门禁与重启复验另见开发交接。

### 同步和事件预览只识别群命令且不推进目标

背景：预览入口虽然禁止写普通 intake，仍调用正式目标/通知命令，并在收尾推进目标。

修改点：把 dryRun 传至命令处理，预览仅分类并返回 command-preview；不授权执行、不回复或写领域状态。预览收尾不调用 goalTick，正式命令行为保留。

验证：24 项覆盖同步/事件下目标草案、开停、纠偏、AC 判定、收到、审阅与通知停止，核对七份领域文件及发送/确认/推进次数；包含普通评估、预览后正式执行和独立正式执行控制。修复前 22 失败/2 通过，修复后 24/24；合成来源不代表真实 Octo 验收。

### 持久回执在 SQL 读取边界限制正文并核对事件时间结构

背景：损坏数据库可让超长 JSON 先跨 SQL/JS 边界后才被拒绝，回执和事件的时间、额外字段也未完整核对。

修改点：查询在返回正文/摘要/时间前按元数据核对类型和字节上限，事件序号保持整数到字符串的有界转换；回执与事件须共享规范时间和固定结构。只开放已核验 UTF-8 数据库，未知编码保留原件，不自动转码。

验证：7 项反例在旧分支均失败，修复后与存储相关合计 79/79，Node 22/24 均通过，checkJs 通过。测试直接观察驱动返回行，包含 UTF-8 字节大于字符数的正文；损坏数据不触发再次执行。最终全量与收尾补偿修复统一核对，不把局部基础当 A0 放行。

### SQLite 打开前核对私有目录与全部侧车文件路径

背景：A0 存储虽检查权威库和锁文件，却未统一拒绝共享可写目录、数据库硬链接及 WAL/SHM/journal 别名，不能把文件名存在当作独占控制与原件保护。

修改点：根目录须为当前用户拥有且不允许其他用户写入；SQLite I/O 前检查所有现存权威/锁/侧车文件的类型、权限、所有者与单链接，拒绝软/硬链接。允许正常消失的临时侧车，不创建伪侧车，不自动修正用户权限。

验证：11 项路径专项初始 10 失败/1 正常控制通过，修复后与存储/请求/回执合计 72/72，Node 22.23.5 和 24.22.2 均通过，checkJs 通过；核对保护目标及数据库字节未改，私有文件在非共享可写目录仍可打开。只覆盖新 opt-in SQLite 存储，完整服务/旧数据迁移未接入。

### 台账结构损坏不能静默归零预算或清空原件索引

背景：合法 JSON 内的错误结构可造成页面 500，也会把未知 tokens 或丢失的预留结构归一化成已上报零用量，削弱预算保护。

修改点：在任何默认值和预算归一化前校验显式结构、身份唯一性及预算字段；损坏则只读阻塞并说明字段，不发出新预留。核对最初 schema-1 的实际存储格式，所有权、索引及用量核心字段缺失同样阻塞；后来新增的可选字段保持兼容，已知用量与未知消耗冻结保持原义。已有目标在控制器和动作加载时也只读，不自动重建、备份或接管损坏台账；只有新目标初始化允许创建台账。底层显式写模式仍保留损坏备份并阻塞。

验证：结构/预算矩阵旧实现先失败，覆盖错误数组、null 项、重复身份、未知计数/限额/预留、缺失总额与错误 owner；验证只读字节不变、控制器和动作不领取代际、不重置预算、旧字段兼容及未知用量仍冻结。最终门禁和隔离 HTTP 数字见开发交接；不扩大真实 UAT 或多 Agent 放行。

### 显式重放恢复孤儿原件索引并保持导入幂等

背景：崩溃可留下完整原件而没有索引；同内容重放只返回 created=0，索引始终缺失，签收因此持续拒绝。索引写失败还会留下被内存误认为已提交的引用。

修改点：持有当前写入代际的同内容重放可恢复索引元数据，原件及时间保持不变，普通读取仍无写入；已索引但原件缺失时要求恢复原件。索引持久化失败回滚内存引用，保留真实孤儿供重试。整批导入先核对所有重放冲突，两个同时到达的相同请求复用首次原件时间，不因服务端时间不同而互相拒绝。

验证：五项底层/导入反例与完整签收恢复反例先失败后通过；覆盖并发只索引一次、所有权失效拒绝、内容/摘要冲突拒绝、缺件不补造、写失败后恢复及原签收请求最终完成。独立临时目录探针恢复后 signed=true、原件字节不变、agentRuns=0。完整门禁见开发交接，不替代业务 UAT。

### 弹窗、成员抽屉和剪贴板操作限制在插件区域

背景：旧弹窗改写宿主 body 的滚动样式，成员抽屉和剪贴板回退向 body 挂载节点，越过插件挂载边界。

修改点：共享插件根节点承载抽屉与临时复制字段，并提供主题变量。弹窗只锁定面板滚动区，按引用计数处理嵌套和乱序关闭；较低弹窗关闭不会抢上层焦点。复制被拒时也清理临时字段并恢复焦点，路由标题查询限定在面板滚动区。

验证：独立渲染回归通过，新增嵌套关闭、原滚动值恢复、宿主样式保持、复制异常清理与成功回执断言。独立 DSH 浏览器确认宿主 body 不变、Esc 后焦点恢复；完整闸门与主题/窄屏结果另记开发交接。未安装 Desktop。

### 程序验证证据固定摘要，冲突重放保留原件

背景：程序证据虽然保存了文件引用，却没有自动固定摘要和字节数；同一运行、闸门与时间的冲突报告还会先覆盖文件，再因记录冲突被拒，导致原结论引用的内容发生变化。

修改点：自动闸门与 fullVerify 的程序记录保存 evidenceSha256/evidenceBytes，工件名包含内容摘要。相同内容重放仍复用，冲突内容写入另一工件并保留原件；引用被替换或截断时现有读取检查降为证据不足。原字符串引用 API 保持兼容；新元数据 API 返回准确 UTF-8 字节数，组件长度保证文件名不过长。

验证：gate-evidence/workflow-run 66/66，通过真实文件落盘、冲突重放、同长度篡改拒绝、Unicode 字节数及长名称反例；整合 gates 14/14、Host 1197/1197、发布工具 12/12 通过，渲染夹具 1 项 UAT 跳过。摘要证明保存后的证据内容一致，不代表命令日志完整或真实 UAT 通过。

### 验证台账读取不再接管写入所有权或覆盖并发状态

背景：验证记录 GET 会领取 writer generation 并在队列外重新加载台账；并发写入可能被读取覆盖，损坏台账也会在启动预加载时被重写。

修改点：GET 在台账队列内加载只读快照、重算当前证据并返回原件；不领取所有权、不持久化求值、不创建缺失文件或损坏备份。预加载同样只读。缺失、损坏或缺少契约时清除旧成功投影并显示恢复提示，隐藏工作流操作；恢复原件并刷新可重新核对。

验证：新增读取不 fencing 原 writer、证据失效不落盘、并发写入可见、缺失/损坏/schema 不匹配及恢复、空目录不创建的回归；渲染检查覆盖恢复提示与操作隐藏。完整数字见开发交接。隔离与合成回归不替代真实业务 UAT。

### 未签收验证目标提前显示报告签收条件

背景：validation-only 目标签收前沿用仓库的 MR 合并或部署条件，直到签收后才纠正文案，误导操作者判断声明终点。

修改点：从冻结契约读取报告终点，签收前显示“验证报告签收”，普通归档显示未签收；签名生效后才显示已签收，不把工单合并或部署链接当作报告签收证据。其它已到达终点保留原来的真实状态。

验证：真实隔离浏览器发现后新增反例，旧实现明确失败；goals 回归覆盖签收前、普通归档、有效签收及既有 PR/合并/部署终点，完整门禁另见开发交接。

### 等待测试规格写入后再刷新

GitHub Node 22 CI 暴露规格消失测试未等待异步写入的竞态；补齐 await，使刷新在实际规格落盘之后执行。验证运行 goals.test.js，集成结果以 PR 当前 head 的 CI 为准。

### 持久化失败回滚状态并保留实际消耗的不确定冻结

背景：失败写入可在内存留下未提交的目标限额、节点和未启动预留；根索引重载可覆盖在途写入。实际运行后的结算失败又不能被当成未运行退款。

修改点：根状态和工作流 atomic 在失败时恢复原对象、数组及其引用，根索引重载与元数据写入共享队列。控制器元数据事务与外部工作分离，程序等待不占用叫停队列；失败的旧状态机推进可重试。用量落账失败冻结新启动，后续拥有权限的写入保存冻结标记；准确结算重试不会重复计费。接管时对已有运行迹象但未落账的预留保持 unknown，已知未启动的预留仍可恢复。

验证：根写失败、根重载竞争、未启动预留反例先失败后通过；覆盖对象引用、字段恢复、失败 tick 重试、等待期间叫停、结算失败跨重载冻结、持久化标记、丢失回执不重复计费与接管恢复。完整门禁和独立探针见开发交接。故障回归为合成注入，不代表实际业务或生产磁盘故障验收，也不放行 C2。

### 目标请求被生命周期拦截时返回 HTTP 冲突以避免界面误报成功

背景：客户端把 HTTP 200 当作动作成功，控制器返回 skipped 仍可能触发成功提示。

修改点：目标开启和目标动作的 stopped 结果映射为 409，提示刷新核对已提交事实，保留已知 sent/ticket 等返回信息。

验证：3 项实际 Host handler 回归覆盖开启、普通动作与已发送消息；当前源码 checkJs、最终全量及隔离 Host 重装结果见交接。无客户端源码或构建产物变更。

### 截断程序工件不能支持 AC 结论

背景：输出末尾的结构化通过断言可以被解析，但保存工件仅保留前缀，导致通过结论缺少完整原件。

修改点：程序工件按 UTF-8 字节限制为 200000，返回原始长度与截断标记，保留完整字符边界。闸门和 fullVerify 遇到截断时保留诊断文件并拒绝写入该报告的 AC 证据，提示缩小输出后重跑。

验证：gate-evidence/workflow-run 76/76，覆盖尾部通过断言反例、无部分证据及 Unicode 截断边界；完整闸门另见开发交接。

### 多卡同时换组时改为原地淡入，飞行副本不再互相遮挡状态文字

背景：独立动效审阅发现，同一帧内两张以上工单卡片同时换位时，过渡层的飞行副本会交叉，
短暂遮住彼此的状态文字，UI-02 因此没有拿到 ship 结论。分组批量切换（按阶段 ↔ 按成员）
必然触发多卡同帧移动，是这条路径的主要入口。

修改点：`client/src/board-motion.js` 先收集本帧的移动，只有一张卡片移动时仍走原有的
650ms 可中断飞行；两张以上同时移动时不再生成飞行副本，改为在各自新位置做 160ms 原地淡入
（`opacity 0 → 1`），淡入随 reset、reduced-motion、卸载一起取消。`docs/ui-redesign.md`
动效表和 `docs/plans/ui/implementation.md` 同步记录降级条件。

验证：`node --test lib/live/board-motion.test.js` 2/2，新增用例断言两张同时移动只产生淡入、
不出现 `.sa-board-flight-layer`，单卡仍产生 `translate` 飞行并在卸载时取消；完整 gates 见
交接记录。隔离实例真实浏览器复核：3 张卡换组只发 3 个 160ms opacity 动画，零飞行副本与零过渡层，55ms 时三张卡同在 0.46 不透明度、各在自身泳道。

### 成员持单摘要不再计入已结束的历史任务

背景：完整任务投影补齐了历史终态，协作成员摘要不能把这些任务继续称为当前持单。

修改点：协作链和成员抽屉共用当前任务过滤；工作、排队和待答问/闸门仍保留，已验收、已合并、已部署、已关闭、失败或停止的历史不计持单。历史任务继续在泳道中按真实状态显示，不删除证据。

验证：任务模型与动效专项 5/5 通过；完整 gates 14/14（215.0 秒）、Host 1810/1810、发布工具 12/12，渲染夹具跳过 1 项 UAT。

### Host 原因/摘要下发稳定 code，英文界面按 code 翻译

背景：英文界面里 AC 行、工作流节点行和台账读问题仍原样显示中文（`没有验证记录`、`AC 验证还没有收口（incomplete）`、`确认被测版本 …`）。客户端只能翻译字典键，Host 投影只给了中文字面量；按中文字符串在客户端猜含义既不可靠也会在改文案时静默失效。

修改点：Host 在保留原文字段的前提下附加 `{code, values}` 的可本地化副本（`verification.js` 的 AC 原因、`workflow-run.js` 的节点原因/摘要、`goals.js` 的台账读问题），共 19 条 code，字符串契约不变、老客户端不受影响。客户端 `client/src/i18n.js` 新增 `codedText(t, text, i18n)`：字典命中按 code 渲染，否则回退原文；`cockpit.js` 的人工 AC 行、台账行、节点摘要/原因、读问题四处改用它。字典新增 `reason.*` 19 条中英双语。工作流程序其余 `reason:`/`summary:`、交付持有与投递错误仍只有原文，记在 `docs/plans/ui/implementation.md` 未完成第 6 条，沿用同一约定补。

验证：`lib/live/verification.test.js`（14/14）断言每类 AC code 与中文原文并存；`lib/live/workflow-run.test.js`（73/73）断言 `workflow.ac-open` 与 `candidate-confirmed` 被持久化；`lib/live/goals.test.js`（137/137）断言读盘错误无 code、计数式读问题带 `ledger.unreadable`；`scripts/render-check.mjs` 新增 4 条英文渲染/占位符/回退断言。完整本地 gates 14/14（216.3 秒）。隔离实例英文界面实测：台账显示 `Candidate confirmed: candidate-ui-1213-final`、`AC verification has not settled (incomplete)`、4 条 `No verification record`，截图在 `verification/ui-ux-2026-12-14/reason-codes-en-ledger.png`。

### 英文界面人工 AC 行按钮改用动作词

背景：英文界面的人工 AC 行把结论词当按钮文案（小写 `passed` / `failed`），与同屏其它按钮的动作式文案（`Confirm candidate`、`Retry node`、`Record and confirm`）不一致；而 `ck.action.passed` 同时还被「{ac} reads as {result}」句式使用，改一处会破坏另一处。

修改点：`client/src/cockpit.js` 拆字典键——`ck.action.passed` / `ck.action.failed` 改为 `Pass` / `Fail` 供按钮，新增 `ck.confirm.result.passed` / `ck.confirm.result.failed` 保留句式所需的 `passed` / `failed`，句式的插值改读新键。重新构建 `client/index.js`。

验证：隔离实例（独立 `DSH_HOME` + `DSH_SUPERAGENT_STATE_DIR`）英文界面实测：行按钮为 `Pass` / `Fail`，弹窗句式仍为「AC-ORD-005 reads as passed.」；1500px 与 390px 两档截图与字段记录在 `verification/ui-ux-2026-12-14/`。完整本地 gates 14/14（215.6 秒）、Host 1811/1811、发布工具 12/12，渲染夹具跳过 2 项 UAT。

### 未报告用量冻结剩余额度并支持授权 Agent 留证验收

停止或失联 Run 的 token 无法核实时，保留已报告消耗与未知标识，冻结全部剩余额度并阻止新增模型尝试；无限额目标也先拒绝新增，重启不解除冻结，重复结算不重复计费。成功节点读回已报告用量，驾驶舱显示冻结和可用零，取消“未报告按零计”的文案。

验收文档移除仅真人执行的走查与验收要求，允许用户明确授权的 Agent 按实际身份留证；版本、授权、独立复核与真实环境证据要求继续适用。

真实 G-000002 保留已报告 2319761 tokens，冻结 3680239，可用为 0，新增预留被拒且台账计数未改变。回归覆盖跨重启冻结、无上限保守处理与重复结算，完整结果见 handoff。

### 未知仓库工作流模板保留诊断并阻止新目标静默降级

背景：读取手写或未来配置时，未知模板被归一化为 validation-only；既改变执行语义，也掩盖配置错误。

修改点：仅缺省模板使用默认值，显式未知值保留在配置摘要中；新草案和开启目标在任何持久写入前检查已启用的模板，未知值返回 400。已有冻结目标继续读取，关闭工作流不隐式启用新语义。

验证：专项 16/16，原基线 10 失败/6 正常模板控制通过；含配置、目标持久化和开启生命周期回归 193/193，Node 22.23.5 专项 16/16，checkJs 通过。无规格时也拒绝未知模板；拒绝保持确认草案、序号及领域文件原样。全量结果见交接。

### 默认验证工作流确认候选后继续逐 AC 检查

背景：默认 validation-only@1 的 confirm-target 未消费候选确认记录，verify-acs 也未被程序控制器识别；已确认的目标仍卡在确认候选。

修改点：confirm-target 与既有契约确认一起消费准确确认记录，verify-acs 复用逐 AC 求值。新确认重开默认流程的证据与人工接受节点，避免等待中的旧签收阻塞新候选重验。人工接受仍需独立显式决定，不因 AC 全通过而自动签收。

验证：隔离控制器先复现确认后仍 waiting-human、手动越过后报未知 verify-acs；定向回归覆盖确认推进、零 worker 调用、AC 通过仍等人及换候选不继承旧通过。整合 gates 14/14、Host 1197/1197、发布工具 12/12 通过，渲染夹具 1 项 UAT 跳过。默认流程最后的 accept 仍没有专用签收写入口，需另补受控操作；本项不宣告该模板完整验收完成。

### 损坏验证原件不得拖垮驾驶舱或退回旧通过

背景：记录 JSON 为 null 时列表读取抛 500；数组会静默消失，损坏记录被跨类型重复计数。最近失败原件丢失后，旧通过还可能继续支持结论。

修改点：读取核对原件对象、ID/类型/时间元数据及已有索引固定摘要；标出缺失的索引原件，合法崩溃孤儿仍可发现。无法核对的验证原件阻塞投影、控制器和终检，签收重放也拒绝；同一原件仅计一次。签收落账前在原子队列内重读验证及签收决定原件，拒绝准入后迟到的缺失/篡改。恢复原件后正常刷新可恢复原结论，不修改或补造原件；被拒的签收意图可保留，但不会完成节点或目标。

验证：原实现的 JSON 形状、摘要/类型篡改与最近失败缺失反例先失败；覆盖 GET 保持 200 并明确阻塞、不写盘、原件恢复、终检不信旧通过及签收重放拒绝。完整门禁与隔离 HTTP 数字见开发交接；不扩大业务 UAT 或 C3 放行范围。

### 工作流动作被拒后保留弹窗与输入

背景：确认候选、接受例外和记录发现处理结论在发出请求后立即关闭弹窗，遇到旧版本拒绝或服务错误时，输入被丢弃。

修改点：三个动作返回实际异步结果，统一等待成功回执才关闭。409/503 时保留候选或说明及打开时绑定的上下文，操作者可继续核对、编辑或主动取消。

验证：渲染反例先命中三个失败；新增失败保留输入、成功后关闭与原动作绑定断言。独立 DSH 真实打开确认弹窗后停止目标，旧实现收到 409 即丢失输入；修复复验与最终门禁见开发交接。未改服务端准入规则。

### 目标索引重建后明确提示历史待恢复

背景：目标总索引损坏后重建，或索引丢失但台账目录仍在时，驾驶舱只显示首次使用空态，操作者无法知道历史列表可能不完整。

修改点：重建索引保存恢复标记，跨新建目标和重启保留；目标 API 投影该事实，驾驶舱沿用现有警示条和空态组件，说明核对备份、恢复索引并重载插件。首次使用仍显示原引导，恢复经核对的无标记索引后解除提示；不会重建缺失历史元数据或把新建目标当作恢复。

验证：两项历史恢复反例修复前失败、修复后通过；目标/引擎/备份定向 222/222。渲染补充损坏/缺失 × 空/非空四种状态；完整 gates 和独立 DSH/浏览器结果见开发交接。未进行真实业务 UAT 或 Desktop 验收。

### 目标索引保留丢回执时已提交的身份与草案

背景：目标创建已落盘但回执丢失时，根事务无条件回滚内存。下一次创建复用同一目标编号并覆盖先前已落盘目标，草案纠偏也会丢失已提交内容。

修改点：失败后只读核对磁盘。确认候选已落盘时保留目标、序号和草案事实并仍向调用方报错；确认旧件时恢复原引用，未知结果拒绝根状态、工作流接管及笔记动作，直到恢复经核对原件后重载。未知结果下重载不重建缺失或损坏原件；序列化失败恢复原图并允许后续重试。未扩大为跨台账事务或自动补齐工作流初始化。

验证：新增 6 项专项；初始 5 项修复前均失败，实际 GoalStore.open 反例原本把首目标覆盖为同号第二目标。修复后保存两个不同目标及连续编号，草案纠偏保留，未知结果三态阻止覆盖。首轮目标/停机定向 147/147；最终 gates 数字见开发交接。无真实模型、外部消息或业务 UAT。

### 目标开启等待规格或草稿回执时不借重载创建新目标

背景：隔离包后复核发现，旧 openGoal 等待草稿回执或 GoalStore.open 等待规格读取时 stop/load，后续会使用新 writer 创建目标；迟到工作流初始化失败也会在新索引里补偿删除已创建目标。

修改点：Engine 开启链绑定入口生命周期，草稿/目标/工作流异步边界核对原令牌，已经返回的真实目标 ID 保留。GoalStore 在规格读取前捕获 writer，读取后、Root 队列、初始化/补偿前复核，旧初始化失败不删新索引里的目标。已经持久的目标仍保留实际事实，不声称跨文件创建可被撤销。

验证：6 项专项在独立 8562c40 源码副本 5 失败/1 正常开启通过；修复后 6/6，真实规格文件 I/O 通过测试进程内 Node 内建导出同步屏障控制，结束恢复原读函数。包含新生命周期可从保留草稿正常创建同一首个 ID，以及迟到初始化失败不删新索引。仅临时目录、无真实 worker/模型/消息/合并；最终全量和重新打包见开发交接，不扩大到所有目标动作/群命令或业务 UAT。

### 收件箱写入失败回滚内存并让幂等重试核对实际落盘状态

背景：已读或处理写盘失败后，内存提前保留 readAt/resolvedAt；相同请求重试会提前返回成功，磁盘却仍是未读/待处理。刷新或保留期清理失败也会遗留内存脏状态。

修改点：收件箱动作共用串行失败回滚，保留原对象引用与正常无变化不写盘的规则；持久化失败后的下一动作先只读核对磁盘，以区分未落盘和成功回执丢失。原件缺失/损坏时拒绝重试，不在动作中备份或重建。首次成功已读时间不会因丢回执重试改写。

验证：已读/处理/刷新真实 EISDIR 反例、变更函数拒绝、丢回执、队列连续重试、保留期清理回滚和原件不可读/恢复均有回归；收件箱与备份矩阵定向 46/46，完整 gates 见开发交接。未发送消息或运行真实模型，不代表业务 UAT。

### 收件箱与通知重载排队并保留待核对原件

背景：load 与在途动作并行，可能返回成功却把变更丢掉，重新打开还会让停止前的动作恢复写权；持久化结果不明后重载会重建缺失或损坏原件。

修改点：两类存储的载入与动作共用队列，旧动作先完成或拒绝，重载才采用磁盘。待核对状态下只读已有原件，缺失、损坏或未知结构拒绝重建；通知台账首次已知空状态尚未创建文件时仍允许重试。

验证：新增 11 项专项，初始 10 项修复前全部失败；包含在途变更、停止后重开、三类未知原件和首次空通知例外。相关存储定向 49/49、checkJs 通过；完整 gates 数字见交接文档。使用临时目录，无真实发送或模型。

### 进件轮次停止后不消费旧批次且信号回执跟随已提交工单

背景：旧 events/sync 轮询在 stop/load 后继续接单或确认消息。Root 写入失败却先标 processed，会丢掉尚未创建的工单；反向的信号回执失败又可能在同步游标停留时重复建单。旧轮询 finally 还能释放新轮询的 busy 状态。

修改点：消息、判断、影子评估、Root 提交和确认边界核对原生命周期；busy 清理由轮次令牌拥有，新轮询不受旧 finally 影响。先提交工单/Decision/游标，再记录信号结果；LiveState 保存已确认落盘的 Decision 副本，去重不信任进行中根事务。回执失败后据已提交 Decision 去重并补齐元数据，不重跑判断或重复建单。影子队列保留已经完成的判断事实，停止后不再启动剩余调用。

验证：新增 13 项专项通过；初始 11 项有 10 项失败，另确认旧影子队列会继续下一模型调用。覆盖两种进件的消息/判断/影子等待、Root 写入失败、信号回执失败、丢 Root 回执、未提交 Decision 隔离、busy 所有权及模型队列。首轮含既有 Engine/通知/Root 定向 188/188，最终完整 gates 数字见交接。全部临时目录和假客户端，真实模型与外部消息 0。未自动复活旧版本已存在的不一致历史，也未宣称所有群指令、评审发送或后台回调均已完成生命周期保护。

### 引擎根状态事务按实际落盘结果处理失败且重载等待在途写入

背景：LiveState.atomic 写盘失败后仍在内存推进 cursor/工单，导致内存 42、磁盘 0；并发 load 还可用旧磁盘覆盖待提交状态。直接回滚所有异常又会误撤销已成功落盘但回执丢失的动作。

修改点：根状态事务保存原引用图，失败时只读核对磁盘；等于本次提交则保留事实并返回原错误，等于原状态则回滚，缺件/损坏/其它未知状态阻止本实例继续 atomic/save。阻塞期间重载只读原件，恢复经核对的原件后可重新加载解除。load 和事务共用串行队列，避免在途旧快照替换。

验证：根状态/存储/通知/备份定向 52/52，含实际 EISDIR、游标与工单引用恢复、变更函数拒绝、成功丢回执、三种不可核对结果、恢复及在途重载。已落盘丢回执行为是保留既有正确语义的回归，不计为修复前失败。完整 gates 见开发交接；不宣称已解决所有外部引用变更、跨实例写入、真实模型或业务 UAT。

### 旧通知泵与客户端不会在重载后继续发送或替换新缓存

背景：通知泵只检查 disposed，stop 后 load 会使旧客户端等待和发送回调重新生效；旧客户端工厂还会覆盖新生命周期已经缓存的客户端。

修改点：通知泵捕获生命周期令牌，在载入、客户端等待、恢复/入队/领取及发送结果后核对；旧回调退出，不修改重载后的台账或继续发送下一条。客户端工厂只在所属生命周期仍有效时采用结果。已开始的发送保守保留 sending，过期后恢复 unknown，不自动重发。

验证：新增 4 项实际 Engine 反例修复前全部失败；修复后相关存储/通知定向 42/42、checkJs 通过，含迟到客户端、成功或失败的迟到发送、新缓存不得被覆盖以及新泵正常可用。假客户端只计数，真实外部消息和模型均为 0；完整 gates 数字见交接。

### 通知写入失败恢复队列且不把成功发送误判为发送失败

背景：通知一次写失败会使 Promise 队列永久拒绝并保留脏状态；恢复 IO 后仍不能重试。发送成功后的落账错误还会被引擎归为发送失败，旧通知实例在停机后也未被关闭。

修改点：通知事务失败回滚并保持队列可用，下次动作先核对实际磁盘，保护已落盘但丢回执的 claim/sent。仅已知首次空状态允许在 notify.json 尚未创建时重试；已有状态缺件或损坏时拒绝重建。引擎分开发送错误和发送后落账错误，后者保持 sending/unknown 并报错；停机关闭通知存储，停止余下 claimed 发送，拒绝旧实例后续写入。

验证：通知/引擎/备份定向 52/52，覆盖首次真实 EISDIR、队列连续重试、claim/sent 回执丢失、发送后 IO、缺件/损坏恢复、变更函数拒绝和停机。实际发送、超时、失败均使用本地假客户端，不向外发送消息；实际 send 错误仍分别为 failed/unknown 且不自动重试。完整 gates 见开发交接；不代表真实 Octo 或业务 UAT。

### Run 台账隔离执行对象并只展示已落盘快照

背景：执行器的可变 Run 被直接保存在台账内，写盘失败仍会使内存显示成功；队列等待期间的后续变化、读取结果的修改和失败的保留裁剪也会污染历史。

修改点：保存调用时冻结输入，独立构造候选台账，成功持久化后才替换已提交视图；get/all/list 返回副本。失败后核对磁盘，确认已提交则保留事实，结果不明则阻止覆盖并要求恢复原件后重载。停止后的排队写入明确拒绝，重载与写入共用队列。状态轮询使用轻量摘要，避免复制完整 trace。实际运行对象不回滚，也不因此重跑模型。

验证：新增 12 项存储测试通过，覆盖失败、丢失确认、未知结果、500 条保留、续接 Session 和冻结候选、停止与重载队列、真实目录阻挡及临时文件清理。执行器与既有存储首轮定向 240/240。500 条、25MB trace 的本机样本中，10 次均值摘要约 0.44ms、单条列表约 0.74ms；不是生产性能承诺。完整 gates 结果见开发交接。

### 手动刷新隔离回归等待实际挂载与读取完成

背景：最终头的一个 Node 22 CI 在手动刷新隔离断言失败，其余矩阵通过。固定 80ms 基线可能早于另一面板首次读取完成，随后把首次读取误判为跨面板刷新。

修改点：渲染夹具等待两个根的资源挂载和初次结果，刷新等待自身 Promise 完成，卸载等待 usePoll 清理后的生命周期标记。保留精确增量、跨面板不刷新和卸载注销三项边界，不放宽断言、不改产品刷新实现。

验证：120ms 慢 B 面板读取的确定性探针，旧断言重现与 CI 相同计数，修复后通过；Node 22/24 聚焦结果及完整门禁见开发交接。Node 22 使用 /tmp 官方二进制，按官方 SHASUMS256 校验，未修用户 Homebrew 安装；这是 jsdom/夹具验证，不是浏览器或业务 UAT。

### 评审回答续派前核对当前意见与权限，拒绝回执不再声称已接单

背景：同一生命周期中，评审在等待信号重放时已被回答、过期、更换、删除，或操作者/评审/执行权限收紧，旧回答仍会派单、写意见与标签。拒绝回执也沿用“已接单/已忽略”标题，和实际结果不符。

修改点：采纳回答前、异步重放后、Root 队列内及后续标签/回执前核对评审身份、有效性和当前操作人权限。执行开关按派发时的配置读取；只改备注不影响有效回答，自己的已提交回执可以继续完成标签。失效请求不覆盖新意见，已开始的重放与派发事实仍保留。拒绝回执显示未接单/未忽略，运行中无法撤销时显示意见已记录。

验证：17 项专项覆盖意见/身份/权限变化、正常备注、排队期间新意见和五种拒绝回执。初始 16 项中 15 项失败，新增队列反例也在独立源码副本复核；相关定向 37/37、checkJs 通过，完整门禁见开发交接。仅实际 Engine 与假影子/派发/发送，真实模型、消息、合并均 0。

### 评审提示发送不覆盖已回答结果并停止旧批次

背景：迟到发送在 stop/load 后继续下一提示，还会把重载后 answered 的评审改回 sent/failed；同一生命周期中，人在发送等待时已经回答，也会被回执覆盖。

修改点：批量提示捕获生命周期，在每次发送及根状态更新时核对；旧回调保留实际发送计数后退出，不写新历史。回执更新保留 answered/expired，已进入这两种状态的评审不再开始新发送，缺少客户端时也不把它们判失败。已开始的发送不能撤销，停止时保留最后已提交记录，不自动重新发送。

验证：新增 8 项专项通过；生命周期初始 3 项全失败，另确认并修复同生命周期人答覆盖、无客户端误判与已回答/过期提示重发。首轮评审/Engine 定向结果及最终完整 gates 见交接，checkJs 通过。客户端仅在临时目录计数，真实外部消息/模型 0；群指令和评审回答内部其他异步路径仍须独立核对。

### 定时调度的旧批次、退款与占用清理不跨重载续用

背景：定时批次在 stop/load 后仍继续下一张，迟到失败还把新自动化计数退回旧值。tick 提交后等待返回会排入新实例；旧 finally 也会清掉新 tick 或运行的占用。

修改点：tick、队列、执行与退款捕获原生命周期，异步提交/模块预检后不续派，迟到失败不退款新 Root。stop 为新生命周期分开 tick 槽、调度队列和占用集合，finally 只清理自己持有的槽或集合。已开始执行的返回仍保留实际结果；新派发继续经过原执行器与退出未知校验。

验证：9 项实际 Engine 专项修复前全失败，含队列等待、成功/失败、提交后等待、计数保护和新旧槽所有权；修复后含既有 Engine 定向 167/167、checkJs 通过。假执行器只记录入口调用，不证明真实 worker 退出或同工单可并行；真实模型/消息/合并 0，完整门禁见交接。此批不宣称已完成同生命周期调度编辑/退款身份或持久化队列恢复协议。

### 调度预留与退款核对同一快照，保留后续自动化编辑和活动

背景：同一生命周期内的失败退款会覆盖操作人改过的计数、下次/上次时间，并误删最后一条无关 run 活动；Root 排队后被停用或推迟的自动化仍会收到旧预留，排入后撤权也能继续派发。

修改点：Root 内核对选取时的自动化快照和当前许可，只排已提交的预留。队列携带该预留的精确快照及活动 ID，退款只有仍匹配时才恢复自己的字段、删除自己的活动；无证明或后续编辑则保留当前状态。执行前复核自动化及当前许可，自己的预留不重复占用预算末个名额，自己的队列占用标记不被误判为其他运行。原暂停退款测试补上明确的预留与活动身份。

验证：初始 10 项中 8 项失败、2 项正常退款/元数据保留通过；新增预算最后一格的正常控制，总专项 11 项。定向与完整门禁见开发交接。临时实际 Engine 与假执行入口，真实 worker/模型/消息/合并 0；计数编辑后保持当前数，不声称已实现持久队列恢复或证明未知执行未发生。

### 信号动作与评审回答不跨重载续写，重放影子结果先隔离后提交

背景：重放、人工接单和标签操作在异步读取后仍可借新生命周期继续；重放等待影子结果后会续写新信号日志，评审链还会继续派单与发送回执。重放已落盘的判定对象直接交给影子判断，也在提交前暴露了内存改动。

修改点：各动作及评审回答捕获入口生命周期，在异步读取、Root/信号队列、后续派单/标签/回执前核对。旧动作以 stopped 退出，已落盘判定与工单仍保留，新调用按既有幂等记录采用并补齐信号回执。影子判断使用独立判定副本，通过同生命周期 Root 事务才发布结果；已停止的评审确认不开始新发送。

验证：修正读取夹具后在独立的 3437d24 源码副本验证 11 项全部失败，补充两次接单重叠、等待信号回执的分支后专项 12/12 通过，覆盖未加载信号、影子成功/失败、内存隔离及评审链不续派/标注/发送。临时目录、假影子判断/执行器/发送，真实模型、消息和合并均 0；完整门禁结果见开发交接。同生命周期更换评审意见及权限收紧仍单独核对。

### 信号台账失败后保留原始证据与去重索引

背景：信号分类、原始记录插入或保留期裁剪写盘失败后仍改变内存，导致未落盘的 processed 状态与去重索引可见，停止后的动作也会假成功。

修改点：信号事务失败恢复原对象、引用、去重索引和保留期删除，进行中读者看到已提交视图。失败核对实际磁盘，保留已确认但丢回执的提交；未知结果拒绝覆盖，恢复经核对原件并重载后继续。重载与事务排队，停止在准入、变更结束及临时文件同步后拒绝写入。信号台账只保存证据，不回滚已在其他地方执行的指令或工单，不宣称跨台账事务。

验证：新增 13 项专项通过（含序列化失败回滚），修复前前 11 项中 9 项失败，覆盖实际 Engine.markSignal、读隔离、插入与去重、丢回执、未知结果三态、2000 条裁剪、载入排队和停机新实例保护。完整回归与 gates 数字见开发交接；无真实模型、外部消息或业务 UAT。

### 停止请求在 Root 事务内落状态与活动，保存失败可正确重试

背景：requestStop 在事务前改动排队/运行中工单；保存失败后内存已呈现停止或待停，重试却可能直接返回成功而未落盘。停止的 Engine 和排队期间已终结的工单也未正确复核。

修改点：停止投影、停止请求与活动统一进入 Root 事务，队列内再核对当前工单状态及原生命周期。失败恢复原图，新调用能真正提交；丢失确认时保留已落盘的请求与第一位操作者，不重复活动。停止后旧请求退出，关闭工单不被误报为已停止。

验证：新增 7 项实际 Engine 专项，修复前 5 失败/2 丢失确认控制通过；修复后含既有 Engine/自动派单/验证循环定向 178/178、checkJs 通过。仅临时持久状态和故障注入，真实 worker/模型/消息/合并均 0；完整门禁与候选包验证见开发交接，不把排队停止等同于已确认真实进程退出。

### 引擎停机后旧目标服务拒绝迟到写入及工作流接管

背景：Engine.stop 关闭工作流缓存后，旧 GoalStore 根事务仍可在异步等待后把新索引 next=99 覆盖回42；旧服务还可新建缓存并接管替代 writer，或覆盖可变笔记。根索引临时名只有 PID/毫秒也有同进程冲突。

修改点：绑定 Engine 的目标服务在根重载/写入、排队变更前后、工作流写入准入及笔记保存处核对所属 Engine 已 disposed；停机旧写返回既有 409，事务回滚，已加载历史仍可读。临时根文件加随机后缀避免同进程同毫秒碰撞。独立 GoalStore 的正常使用保留。

验证：四项停机反例修复前失败，补同毫秒双保存，目标/引擎/验收定向 212/212。首轮新断言误用 status，已按既有 goalError.httpStatus 验证 409，并保留失败日志。完整 gates 见开发交接。无实际模型或外部消息，不声明全局跨实例/所有 native IO 阶段已具备 fencing。

### 自动验证循环不跨重载或暂停继续下一阶段

背景：单张 CI/执行器有生命周期检查，但旧 verifyOpenTickets 循环在等待 CI、验证或 MR 对账后仍能在新生命周期调用下一张工单或落验收回执；等待期间暂停也只在入口生效。

修改点：验证循环入口捕获生命周期，模块加载、逐张处理及各异步结果后核对原令牌与当前暂停状态。停止前的循环不继续孤立 MR 对账、自动验证预算、CI、验证或后续验收；旧写入失败按原生命周期退出，新调用仍可工作。已持久的观察/尝试保留实际事实。

验证：新增实际 Engine + 假平台/验证器专项 8 项修复前全失败，覆盖 CI、验证、手工仓、对账、初始停止、异步模块加载和中途暂停；相关门禁结果见开发交接。真实模型、合并和消息均 0；不宣称本批完成定时派发、目标命令或所有同生命周期对象变更的核对。

### 接管工作流时保留前任最新台账并拒绝用旧快照覆盖损坏原件

背景：新实例预加载后，前任仍可能完成结算或写入证据。原接管只重读所有权，再把预加载的旧完整状态写回，使已记账用量、证据索引和契约倒退。

修改点：接管在原文件锁内以只读方式重新加载并校验完整台账，再换代写入；当前原件缺失、损坏、未知 schema 或用量结构不可核对时拒绝，不用旧内存重建。失败仍恢复原对象引用和本地标记，实际已启动但未结算的预留继续冻结。

验证：新增三项回归修复前均失败；台账测试 67/67，涵盖最新契约/节点/等待/结算/索引保留、四种损坏与缺件拒绝，以及失败接管重试和未知用量冻结。完整 gates 结果见开发交接；未运行真实模型或业务 UAT。

### 工作流文件锁不再仅凭年龄删除活跃或身份未知的锁

背景：锁超过十秒便被当成崩溃残留删除，耗时写入可因此与新 owner 并行落盘，使磁盘从第二代退回第一代。重复调用旧释放回调也会删除后继锁。

修改点：锁持久记录实际进程 PID 与随机 token，释放只作用于本 token；回收须同时满足锁已过期、身份可核对、实际进程已退出，并串行化回收者后重新读取身份。活进程、缺失/损坏身份及无法确认的回收锁继续阻塞，须确认相关实例退出后人工核对；不拿“时间很久”代替进程退出。

验证：实际在途写入反例修复前出现新 claim 第二代、最终磁盘第一代；活锁/旧释放/未知身份回归修复前失败。补充系统进程查询 EIO 反例后，只明确 ESRCH 才作为退出；最终台账 77/77，含死亡锁双竞争者仅一人持锁、后继锁保护。实际文件复验为原写入期间接管拒绝、写入完成后接管第二代、旧写拒绝、无锁残留、模型运行 0。完整 gates 见开发交接；仍是本机单 owner 保护，不声明 C2 放行。

### 工作流释放后保留代号高水位阻止旧实例重新写入

背景：释放把 owner 清空后，下次接管从第一代重新计数。引擎以稳定目标 ID 认领时，仍持有第一代的旧实例可能重新匹配所有权，覆盖新的台账。

修改点：接管和显式恢复保存独立的 ownerGeneration 高水位，释放保留该字段；旧台账从已有 owner 代号迁移，缺省字段继续兼容。非法或超过安全整数的代号阻塞，代号耗尽拒绝递增，不允许舍入或复用。

验证：三项新增反例修复前失败、修复后通过；台账测试 70/70，覆盖同进程稳定身份的 1→2→释放→3、旧写入拒绝、旧台账迁移/释放/恢复及非法/耗尽代号。完整 gates 见开发交接；不代表 C2 并发写入或真实模型 UAT 放行。

### 工作流所有权写入失败恢复内存状态并支持重试

背景：接管、人工恢复和释放未使用普通事务的失败回滚；磁盘拒绝写入后，内存可能提前换代、解除阻塞或丢失 owner，使后续重试失效。

修改点：三个所有权生命周期操作在队列和原有文件锁内保存状态图与本地 owner/generation/blocked，写入失败恢复原对象及引用；不解除未知用量冻结或绕过所有权隔离。

验证：台账测试 64/64，新增三个反例修复前全部失败、修复后通过。独立临时目录实际 EISDIR 写入故障覆盖三项操作，磁盘和内存保持原值、锁清理、同操作重试成功，未运行模型。完整 gates 结果见项目交接。

### 工作流排队动作在关闭后拒绝而非回执未落盘的成功

背景：关闭前已排队或正在等待的工作流动作可绕过入口 closed 检查，底层 write 丢弃写入却返回成功，留下内存变化且磁盘不变。

修改点：队列内写入检查、fenced 写入、接管/恢复及底层写入均重新确认实例未关闭；临时文件同步后也检查，关闭后的失败正常回滚并返回409。已停止实例不能成功回执排队的变更、原件追加或恢复。

验证：修复前探针 rejected=false、内存出现未落盘摘要而磁盘未变；台账定向82/82，补排队变更/原件/恢复和等待中的关闭。完整 gates 与最终重新打包见开发交接。初版整包9145ac0验证保留为历史，不作为本项最终候选。

### 按关键流程复核 AC 分类并区分真实记录与可复跑源码

背景：独立服务尚未交付，旧引擎与新存储基础不能让关闭插件后仍运行的场景进入待真实验收；首交记录也不代表所有固定模板运行组合均真实通过。

修改点：AC-ORCH-039 收紧为尚未实现/待验，保留局部存储实证入口；002 分开实际单实施/独立复核与固定模板源码/回归。59 条持续保留限定证据与剩余条件。

验证：分类汇总现在已有实现 6、部分实现 38、尚未实现 15；验证为首交适用范围 16、自动化 24、待真实 4、待验 15。台账门禁核对 59 个唯一编号、证据引用及汇总，不能替代完整验收。

### 同步分期进度并建立 59 条 AC 的实现与证据台账

背景：产品设计首页仍写尚未实施，历史风险段落与已完成 C1 首交、后续稳定性修复混用；59 条完整系统 AC 缺少逐条当前状态。

修改点：新增独立 AC 台账，逐条区分实现、限定验证范围、证据和剩余条件；同步设计、文档索引及交接。文档门禁检查 59 个唯一编号、状态、证据引用/路径和汇总一致，不把该检查当产品验收，不把首交局部通过换算为完整完成率。

验证：新增 9 项台账校验回归，包含漏项/重复、虚构状态、无证据及汇总漂移；定向和全量结果见开发交接。初始分类为已有实现 6、部分实现 39、尚未实现 14；完整系统验收仍未关闭。

### 按 ADE 典型能力明确超级智能体面板的 C1–C3 分期

背景：面板已有工单、工作树、差异和逐项证据，需要明确从目标到审阅、接手和真实验收还缺哪些能力。

修改点：产品设计更新至 1.8。C1 补齐目标内审阅和受控接手，C2 明确并行现场重建和整合审阅，C3 明确获准浏览器验证与实际部署绑定。记录 D93–D104 和 8 项增量验收场景。

验证：`npm run gates` 14/14（211.8 秒），Host 1158/1158、发布工具 12/12。现有渲染夹具的 1 项 UAT 检查因无启用入口跳过。59 个本地链接、104 项决定、8 项 ADE 场景、59 项系统 AC 映射、6 项 NFR、文档检查、发布预演与 `git diff --check` 通过。未执行新增场景的真实试点。

### 收敛 ADE 首交并明确并行写入与浏览器试点门槛

背景：优先验证操作者能否从目标查到有效证据并安全接手。并行写入和浏览器能力需有可观察的实际需求。

修改点：产品设计升为 1.9。C1 首交改用一个已核验后端和真实单 Agent 工单验收审阅、接手与交付。C2 并行写入与 C3 浏览器取证按实际问题、保护条件和对照结果决定试点及扩大。保留完整系统验收，新增 D105–D113。

验证：`npm run gates` 14/14（212.0 秒），Host 1158/1158、发布工具 12/12。现有渲染夹具 1 项 UAT 检查因无启用入口跳过。59 个本地链接、113 项决定（原 104 项保持原文）、8 项 ADE 场景、59 项系统 AC 映射、6 项 NFR、文档检查、发布预演和 `git diff --check` 通过。未执行真实首交或试点。

### 发布前保留设计和交接引用的变更记录原件

背景：发布脚本聚合后删除 changelog.d 碎片，交接与产品设计的四条链接将指向不存在的文件。

修改点：将四份被引用的原件逐字归档到 docs/changelog/source-notes/2026-12-11，相关链接改指向归档。开发碎片仍由既有发布流程聚合和删除，不改变版本或发布行为。

验证：四份归档与当前原件逐字节一致；四条引用目标存在，归档本身无相对链接；check-docs 与 git diff --check 通过。未执行发布或 Desktop 安装。

### 人工决定写路径落盘实测（确认候选版本）

背景：此前的 UI 复核只做到「表单可打开、按钮按条件禁用」，人工决定的写路径（服务端落盘、回执、UI 回读）没有实测；C1 验收要求「能作出一次实际决定」并有回执可查。

修改点：只在文档与证据里记录一次真实提交，不改产品代码。在隔离实例上对 G-000002（真实 C1 归档物料复刻载体）走完 UI 的「确认候选版本」，落盘 `dec_e8019ca4759e437b.json`（`decision=confirm`、`target=e8ce7f5`、`contractRevision=3`、`actor=local-operator/panel`、`at=2026-12-14T05:31:27.191Z`），`workflow/G-000002/state.json` 的 `contract.confirmedAt/confirmationRef` 同步更新，UI 回读时间戳与记录逐字一致。

验证：`goals.json` 哈希 `5b83d3…` → `d022aa…`；新增 `workflow/G-000002/records/dec_e8019ca4759e437b.json`。真实状态当前没有 goals，所以没有在真实 `live.json` 上落决定；载体仓库缺 `docs/specs/use-cases`，写入后契约 AC 列表为空（验收 0/0）属载体缺文件。AC 级人工决定与决定回滚入口未验。证据在 `verification/c1-write-2026-12-14/`（gitignore）。

### 补齐 C1 协同产品设计与决策记录

背景：产品设计 1.6 已明确岗位与实例分离、逐步授权和 Octo 简单决定，需要把未决交互收敛成实施和验收可依循的行为。

修改点：产品设计升为文档修订 1.7。补齐岗位库、实例与交接、计划权限、类别授权与局部阻塞、Octo 绑定、独立投递尝试及并发决定、目标概览、深链接与页面状态、停止恢复、唤醒与预算核对、后端角色核验、A0/C1 验收和试点投放、来源评估、证据与签收、旧版兼容、C2 并行整合和 C3 部署验收；记录 92 项代理决策、理由和影响，同步 README 索引，并列出现有隔离实证对应的试点放行阻断。

验证：全量闸门 14/14（211.7 秒），Host 1158/1158，发布工具 12/12；渲染夹具跳过 1 项无可用 UAT 入口的检查。22 项 FR、6 项 NFR、59 条 AC 及其设计映射、92 项决策编号、产品设计本地链接与 `git diff --check` 通过。独立临时状态和替身 Octo 核对两项现状：群预览草案 +1、发送调用 +1 且游标不变；另一个监听群可由旧指令停止原群的活动目标。在临时 Git 仓库验证两个子候选各自通过而组合候选失败、修复需要新候选；另用隔离数据复核部署身份函数及发现归并，确认当前身份函数无需部署 ID，先前报告的乱序重放会重复计数。用替身 CLI 核对同版本更换执行路径可能复用旧可用结论；本机双进程隔离演练核对台账所有权与预加载状态接管后的已耗/未知额度连续性。独立预算台账演练核对未知预留继续占用、重复上报与未归属用量的现行边界。隔离检查确认旧回调可覆盖新成功，过期项可向移出监听的旧群尝试发送；合成输入核对来源元数据和长消息 ID 的现有投影边界。隔离路由函数验证旧工单链接正确，扩展的目标和决定修订字段尚不参与返回栈同页判断。隔离 AC 求值复核历史原件缺失可阻断最新通过、旧例外可覆盖同范围的后来失败、旧失败迟到后可能以入账时间覆盖新通过；隔离工件写入失败后，旧控制器仍保留短摘要并派发后继。隔离派单调用核对旧普通工单的候选回退、明确工作流分配的阻塞及当前派单阶段的职责筛选边界；合成超额 Bot 文件确认旧读取会带提示截断超额定义，临时岗位库确认旧完整列表保存会覆盖先前新建项。临时仓库和配置证明当前未知模板会归一化回退、旧确认卡可以用变化后的规格启动。本次仅变更文档，未执行 A0、真实 Octo 或实地 UAT。

### 清理旧设计与历史开发指令，统一当前文档入口

背景为旧目标方向、工作流评审、历史交接和灰度线框仍混在开发入口中，与当前产品设计和 UI/UX 规格容易产生歧义。

修改删除 23 个过时文件，包含旧评审/规范、工作流方案、通知与改进旧稿、重复变更原件、旧线框和执行截图。现有目标状态/动作、43 条 AC-SDLC 与 10 条 FR-SDLC、Bot 兼容说明提炼到 reference，状态检查和已有测试只改对应文档路径。整理文档导航、交接当前基线与 UI 开发流程，修正产品、系统需求、详细设计和原型入口，保留当前两份主设计、59 条 AC 台账、C1 验收、现行操作说明、用户指定原型及正式发布历史。

验证核对 23 项删除清单、有效引用、43 个 AC 与 10 个 FR 编号保留、10 个页面状态与 13 个原因码一致性。完整 gates 14/14、Host 1804/1804、发布工具 12/12、仓库文档与差异检查通过，渲染夹具跳过 1 项 UAT。原型与正式业务验收按各自已记录范围理解。

### 按当前实现与证据统一 UI 开发交接

背景：交接虽追加了多轮记录，实施基线和下一步仍保留旧起点，英语原因、多卡遮挡与真实 C1 复验状态互相矛盾。

修改点：以 0603d94 为核对版本汇总 UI-01–UI-05 实现与剩余条件，记录精确 Node 22/24 推送和 PR CI 已通过；更新接续基线与可执行下一步，区分归档材料回放、隔离候选确认写入和真实逐 AC 验收。保留历次原始范围，不将缺少规格的 0/0 或归档候选的不同身份算作完整 C1 通过。

验证：核对 Git、PR #175、远端 CI、当前源码及本机两份 C1 evidence.json 和落盘决定原件；文档与差异检查通过。不改运行代码，不重跑业务决定或扩大验收结论。

### 交接记录 PR #165 已合入 develop 与后续处置

背景：PR #165 已在 head `117bd35` 的必需检查全绿、本地 gates 14/14 后由授权 Agent 留证评审并合入 `develop`，项目交接需更新基线与下一步。

修改点：`docs/handoff.md` 记录 merge commit `b4a38dd`、评审范围与未发版事实；下一步改为试点 PR #168/#167 处置、发布批次与下一阶段门槛。

验证：`node scripts/check-docs.mjs` 与 `npm run gates`（文档闸门部分）通过；其余闸门不受本次纯文档改动影响。

### 多 Agent 编排系统需求与产品设计（讨论稿）

背景：明确 dsh-superagent-panel 的独立编排产品定位，以工作流管理确定边界，允许 Agent 在边界内协同探索；整轮设计按新的变更碎片机制统一记录，文档修订不触发软件包升版。

修改点：
- 新增系统需求与产品设计 1.6：独立内核/DSH 插件入口、代码/Agent/人的职责、专职协调者、成员直接交流、动态计划和 A0/C1–C3 路线；22 FR、6 NFR、59 AC 及设计映射。
- 明确默认观察再逐类放开、整版采纳/要求修改、结论与下一步优先、即时提醒与异步待办；首期使用 Octo 提醒并支持群内直接处理简单决定，包含身份、版本与幂等边界。
- 新增目标概览、协同详情、决定详情与窄屏 SVG/PNG，修正专职协调者示例；同步 README 和旧工作流文档关联。新计划预览/通知/群内决定状态仍待补绘。
- 整合本轮待发布记录并明确文档版本与软件版本独立；保留旧操作/检查历史，后续按发布流程统一定版。本轮不修改软件包/锁文件版本和已发布 CHANGELOG，不修改业务代码。

- 明确岗位定义 → Agent 实例 → Run；默认组队、协调者按需生成并保留岗位、职责冲突与有效执行说明、定义版本及旧 Bot 兼容，新增 FR-022 和 AC-055–059。实例跨目标身份/记忆与新增管理界面待继续设计。

验证：`npm run gates` 14/14（181.0 秒），Host 1158/1158、发布工具 12/12；渲染夹具 1 项 UAT 检查因无启用入口跳过。22 FR、6 NFR、59 AC 的编号及需求/验收/设计映射、101 个本地链接、4 份 SVG/PNG 结构及尺寸检查通过；沿用此前线框实际渲染和目视检查结果。发布预演成功且输入文件不变，当前两项碎片预计聚合为 1.6.0；文档/碎片与 `git diff --check` 通过。未修改软件包版本或已发布 CHANGELOG，未执行正式发布。新岗位/协同能力尚未实现，未执行 A0、真实 Octo 或 UAT。

### 明确独立编排内核与 C1 技术详细设计

背景：产品设计 1.7 已明确协同边界和用户路径，需要可实施评审的技术契约及 A0/C1 验收依据。

修改点：定义编排内核与宿主桥、权威数据模型、本机受控接口、授权、计划、调度与对账、Octo 和证据交接、迁移回滚，以及 C2/C3 扩展。记录 11 项技术决定，关联产品设计与 README。

验证：`npm run gates` 14/14（211.8 秒），Host 1158/1158、发布工具 12/12。现有渲染夹具的 1 项 UAT 检查因无启用入口跳过。新稿 28 个本地链接、59 项 AC、6 项 NFR、11 项技术决定及请求示例校验通过。产品稿保留 92 项决定，文档、变更碎片和发布预演通过。A0、真实 Octo 与 UAT 待执行。

### 增加项目开发交接规范与 Agent 接手入口

背景：项目进度、试点证据和集成状态分散。新 Agent 需要可核对的当前基线及接手步骤。

修改点：新增项目交接、工单模板与维护规则，在 AGENTS 和文档索引接入阅读路径。记录 C1 证据和未完成项，提出复用现有工单运行记录的交接卡方案。

验证：`npm run gates` 14/14（211.6 秒），Host 1159/1159、发布工具 12/12。现有渲染夹具因无启用入口跳过 1 项 UAT 检查。259 个本地链接及适用锚点、发布预演和 `git diff --check` 通过。

### 分类整理 docs 并清理已被替代的旧文档

背景：工作流方案、现行实现参考和历史快照混在同一层，旧功能清单及 Bot 草案容易与现行说明混用。

修改点：新增文档导航，按工作流、实现参考和历史材料归类 9 份文档。删除过时的功能成熟度清单与旧 Worker Bot 设计稿。保留旧 Bot 规范的迁移对照、验收材料、原型、发布历史和主要文档入口。更新受影响的索引与引用。

验证：`npm run gates` 14/14（211.6 秒），Host 1158/1158、发布工具 12/12。现有渲染夹具 1 项 UAT 检查因无启用入口跳过。33 份 Markdown 的 243 个本地链接及适用锚点核对通过，发布预演与 `git diff --check` 通过。

### UI-05 设计归档补同步（动效实现、状态与读取健康、台账保守显示）

背景：UI-05 要求「更新 `DESIGN.md` 与生成 sidecar」，但 `DESIGN.md` 的动效一节还停在此前的 650ms 单次过渡，也没有 UI-03 新增的页头元信息（最后活动 / 读取于 / 状态已更新）、读取失败状态和验证台账原件缺失时的保守显示；`.impeccable/design.json` 只有 9 个组件，与实现不一致。

修改点：`DESIGN.md` 的 Task movement 改成实际实现——单卡走 650ms `cubic-bezier(.16,1,.3,1)` FLIP/WAAPI，多卡同时换组整组 160ms 原地淡入、不用飞行副本（结构性避免互相遮挡），替换点写明在 `useBoardMotion` 的多卡分支；Goal workspace 一节补页头元信息与读取失败行为、验证台账「未验证 / 没有验证记录」和「验证台账待恢复」的保守显示。`.impeccable/design.json` 新增 `Status tag (updated)` 与 `Read failed status` 两个组件及对应 html/css，补一条页头元信息规则，更新 `generatedAt`。

验证：`node scripts/check-docs.mjs` 通过（110 碎片）；`node scripts/build-client.mjs --check` 确认产物未变（本轮无客户端源码改动）；成员页「现在在干什么 / 参与目标」与点击回驾驶舱由 `scripts/render-check.mjs` 的成员夹具断言覆盖，本轮只核对归档、不改行为。真实浏览器动效与读取失败证据沿用 `verification/ui-ux-2026-12-14/`。

### 将 UI-01 至 UI-05 纳入产品前后端联合交付

背景为用户确认 UI/UX 纳入当前产品计划，要求正在开发的 Agent 能按对应业务切片执行前后端任务。

修改在 product-design.md §11.4 明确 C1 基础、A0 与完整协同实现包、C2/C3 的 UI 归属，列出前后端任务、数据依赖和共同接受条件。UI-04 的异常条件随对应功能收口，UI-05 跟随配套页面能力。同步 ui-redesign.md 和 handoff.md 的分期、执行顺序、任务交接内容，并记录 D114–D115。

验证覆盖三份文档的 UI 编号、任务/依赖/验收映射、相对文件与章节引用，以及完整 gates 14/14、Host 1804/1804、发布工具 12/12、仓库文档和差异检查。渲染夹具跳过 1 项 UAT。代码实现与联合业务验收按后续任务记录。

### 真实 C1 材料复验新 UI 的候选差异与台账显示

背景：UI 交接的未完成第 1 条是「在获准真实 C1 工单上复验候选差异、逐 AC 原件与最终工作流决定」。当前真实状态目录已没有 `goals.json` 与 `workflow/`，G-000002 与候选只存在于 `verification/c1-retest-2026-12-11/` 的归档原件里，原 Run 结果目录也已清理，无法直接对活状态复验。

修改点：把归档的真实台账（`final-goal-open.json`、`current-ledger.json`、`first-real-candidate.json`）装进隔离状态目录 `/tmp/dsh-c1-replay/state`（fixture 骨架 + 真实数据），用独立 `DSH_HOME` 起实例复核新 UI；未改动真实状态目录，也没有候选确认等写操作。回放时清空未随归档保存的 `recordRefs`，让台账可读但逐 AC 结论保持「未验证 / 没有验证记录」的保守显示。

验证：真实 G-000002 台账显示 5 条 `AC-C1DELIVERY-01..05` 与真实标题、模板 `change` v3、节点 delivery/gates/testing、终点 `pr-ready`、候选 `cand_4d835131806e0392`、计数「AC 通过 5、例外 0」；点「审阅候选差异」打开真实改动（2 个文件 · +17 −1，候选 `cand_7cc67ee1433a0ab9` · `90d4b34cc0`，基线 `9dde5432`，内容为 `docs/delivery.md` 与 changelog 的真实修改）；真实工单 `tkt_8bf445bf938d4ea4` 抽屉显示闸门 `c1-delivery-ac` 未通过（退出码 1）、精确候选 `e8ce7f5` 修订 2 与 `local` 确认时间。台账原件缺失时显示「验证台账待恢复」，不冒充通过。证据在 `verification/c1-replay-2026-12-14/`（gitignore）。

### 固化动态协作工作台的 UI/UX 设计规格

背景为本轮用户以 goal-cockpit.html 为基准，要求将需要你、候选证据、AC 回执与动态协作原型整理为后续前端开发依据。

修改包含 docs/ui-redesign.md 的新版信息架构、视觉、协作链、泳道、卡片流转、阻塞恢复、候选换版、动效、数据衔接与验收规格，同步产品上下文、页面与开发流程入口和项目交接。独立 C1 原型随设计保留素材及模拟边界。

验证包括原型交互检查通过、Ego Lite 的协作与验收路径走查、6 份文档的相对文件引用检查，以及本轮完整 gates 14/14、Host 1804/1804、发布工具 12/12 和差异检查。渲染夹具跳过 1 项 UAT，真实业务验收按独立记录核对。正式宿主接线、完整最终候选差异、双语与双主题、真实事件驱动及逐帧性能验证列入后续实施范围。

### 区分 Desktop 发布包安装与 dev 工作树安装

背景：README 将本地 checkout 路径列为 Desktop 安装选项，会把日常使用的 profile 链接到开发工作树。

修改点：README 安装节分别说明 Desktop 的 `file:…tgz` 发布包安装和 dev 的 `link:` 工作树安装，并链接到隔离验证步骤。

验证：`git diff --check`、安装节静态断言和 Bash 命令块语法检查通过。安装与启动留待实际环境验证。

### 交付状态说明：真实 PR、精确 head 与必需检查

## GitHub 交付状态说明（首轮）

- 根因：原说明把推送输出的 PR 链接直接作为 `mr-open` 依据，未区分创建入口、真实 PR、交付版本和 CI 就绪条件。
- 修改：仅在 `docs/delivery.md` 的「面板侧的工单状态」落实 AC-C1DELIVERY-01–03，说明真实 PR 身份与分支核对、实际 head SHA 与交付提交完全一致，以及精确 head 上 Node 22、Node 24 必需检查通过后才可判定 `pr-ready`；保留人工评审与验收。
- 验证：定向静态检查 AC 01–03 文义、指定用词和两文件修改范围；`git diff --check` 通过。整仓闸门由执行器运行，未验证真实 PR 或远端 CI。
- 待办：AC-C1DELIVERY-04 由操作者审阅首个冻结候选后补齐，保留已实现内容，再重新冻结和验证；独立复核及 AC-C1DELIVERY-05 人工验收尚未完成。

### 补齐人工处理原件校验的故障回归矩阵

背景：人工处理原件检查已接入投影及终检，需要单独固定各类损坏和绑定漂移的边界，避免后续重构只保留正常路径。

修改点：新增 finding-resolution 独立测试，覆盖旧元数据、缺件/解析错误、索引缺失、篡改、人员/说明变化、新观察/契约及请求绑定变化；同时证明只读投影不改历史，新复发无需恢复上轮处理原件。

验证：新增 13/13 通过；本项只增加回归覆盖，最终全量数字见开发交接。

## [1.5.340] — 2026-12-09

### 需求与设计 1.4：首期 Octo 提醒和群内直接处理简单决定

**背景**：用户确定首期沿用 Octo 主动提醒，并须支持在群内直接处理简单决定；同时确认待办按目标归类、决定独立、影响优先排序和手动置顶。

**修改点**
- 系统需求与产品设计升为 1.4，定义目标通知绑定、版本专用决定码、采纳/要求修改/不采纳及普通预设选项；合法回复直接生效并回执，复杂取舍回面板。
- 明确 fromUid/目标授权、跨群与旧码拒绝、消息重放幂等、面板并发和未知发送核对；不将任意自然语言推断为授权，不把简单回复再送面板二次确认。
- 新增 AC-050–052，共 52 条 AC，真实 Octo 提醒/决定闭环纳入 A0/C1。同步索引和旧文档关联；未修改运行代码/绘图，未实际对外发送消息。

**验证**：21 项功能需求、6 项非功能要求、52 条 AC 的编号/验收/设计映射、99 个相关本地链接、元数据一致性及 `git diff --check` 通过。`npm run gates` 13/13（180.8 秒），Host 1158/1158；渲染夹具 1 项 UAT 检查跳过。不代表已实现或通过真实 Octo 验收。

## 历史版本

- [0.2.0–0.9.13](docs/changelog/0.x.md)
- [1.0（1.0.0–1.0.24）](docs/changelog/1.0.md)
- [1.1（1.1.0–1.1.19）](docs/changelog/1.1.md)
- [1.2（1.2.0–1.2.6）](docs/changelog/1.2.md)
- [1.3（1.3.0–1.3.0）](docs/changelog/1.3.md)
- [1.4（1.4.0–1.4.0）](docs/changelog/1.4.md)
- [1.5（1.5.0–1.5.339）](docs/changelog/1.5.md)
