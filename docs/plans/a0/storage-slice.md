# A0-A 第一片：持久存储与唯一控制者

依据 [产品设计 A0 顺序](../../product-design.md#80-a0-架构验证前置) 与 [详细设计 A0-A](../../orchestration-detailed-design.md#111-可分审实现包)。此片不启用独立模式、不迁移旧目录，也不替代 Engine。

1. 先实现 `lib/orchestration/store.js` 的窄 SQLite 适配：同一根目录持有内核生命周期排他锁，接管在持久事务中递增 ownerEpoch，关闭后旧句柄不可写。锁不依赖 PID 存活判断或超时。
2. 已补请求主体/作用域/请求键的持久回执，与本地业务变更同事务提交；核对重启、重复、冲突和提交确认丢失。新 SQLite schema 2 的回执/事件为附加表，schema 1 须明确 upgrade=true 才升级；initialize=true 不替代升级授权，失败回滚 DDL 和 epoch。这不是旧 Engine JSON 迁移。
3. 再接独立服务、受保护命令入口、旧模式检查与兼容执行。只有进程锁、模式与原状态核对通过才允许启动；未知运行不重做。
4. 最后做 A0.1：实际只读 CLI、运行中重启与同一身份查询，再按设计进入 DSH 桥及跨后端。此片的存储测试不能替代这些结果。

本片使用独立 SQLite 锁文件上的生命周期 EXCLUSIVE 事务取得操作系统文件锁，权威数据库另开短事务并使用 WAL、foreign_keys 和 FULL synchronous。两者都位于专用目录；锁文件永不由超时删除，持有连接关闭或进程崩溃后由 SQLite/操作系统释放。接管读最新数据库，递增 ownerEpoch 并提交，然后才能返回写句柄。持有者的 PID 仅可作为诊断，不能决定夺锁。

默认不创建存储，初始化须明确声明；目录须为当前用户拥有且不可由其他用户写入；权威库、锁及现存 WAL/SHM/journal 在 SQLite 打开前统一检查私有普通文件、所属用户和单链接，拒绝软/硬链接别名；目录有旧 live.json、live-state.json、goals.json 或其它未迁移材料时拒绝初始化，等待显式迁移工具。缺数据库、未知 schema/application id、模式不符和序号耗尽都拒绝写。失败不改旧领域文件。此片尚不创建正式 runtime-mode 文件，因此不能据数据库存在自动把插件切到独立模式。

验证使用临时目录和真实子进程：存活占用拒绝第二控制者，SIGKILL 后锁释放且 epoch 延续；旧句柄/泄漏事务句柄拒写；事务抛错或异步回调回滚；未知版本与模式不改原件；普通关闭重开可持续读写。Node 22 与 24 分别核对 SQLite 实际版本和行为。Node 22 的实验性警告保留，不宣称其它 Node 22 小版本或平台已验。

首片专项：30/30，Node 22.23.5 与 Node 24.22.2 均通过，SQLite 均为 3.54.1；Node 22 保留实验性警告。新模块已加入 checkJs。事务提交确认丢失且无法回滚时冻结当前句柄，不能假称回滚；本地请求回执已在后续切片补齐：相同主体/作用域/请求键与内容返回原回执，不同内容冲突；回执读取重新授权，写权限撤销仍可保留合法历史读取。回执和本地业务变化/事件同事务，实际外部动作仍未接入。

schema 2 的存储/请求/回执专项合计 61/61（原存储 30 + 请求编码 13 + 回执/升级 18），Node 22/24 均通过；随后路径专项新增 11 项（初始 10 失败/1 私有目录控制通过），与前述合计 72/72，Node 22/24 均通过。读取边界再补 7 项（原基线 7 失败），现相关合计 79/79，Node 22/24 均通过。持久 JSON、摘要和时间在 SQL 返回边界限字节/类型，事件时间与结构不一致保留原件并阻塞该回执；SQLite 编码只开放已核验的 UTF-8，不自动转码。字节预检采用 [SQLite octet_length](https://www.sqlite.org/lang_corefunc.html#octet_length) 的列元数据计算，避免先将超长正文传到 JavaScript 再拒绝。

JSON 文本按 UTF-8、256 KiB 和深度限制解析，拒绝重复键含 Unicode 转义；按排序键冻结快照并生成完整 SHA-256，数组顺序保留，长事件序号用十进制字符串。命令族字段规则、可信入口身份及实际权限来源尚未接入，内部 authorize/perform 是仓库受信同步回调，不能作为通用 SQL 或外部执行接口。角色/计划等完整领域表及旧数据迁移器仍待后续切片。

当前边界：未接 Engine、HTTP、CLI worker、DSH 桥和迁移器；未核验真实运行退出、外部动作及预算延续。完整 AC-ORCH-039/043/044、A0-A 和 A0.1 均不能因此关闭。

## 2026-12-18 独立本机控制入口

本次在存储层之上增加 [KernelControl](../../../lib/orchestration/service.js) 和 [本机命令](../../../scripts/kernel-control.mjs)。从包根目录用支持 node:sqlite 的 Node 启动，状态目录使用独立绝对路径。控制入口以当前操作系统用户为主体，复用目录权限、独占锁、模式检查与持久回执。只接受固定任务，不开放监听端口、任意命令、提示词或仓库写操作。

```sh
state_dir=$(mktemp -d)
node scripts/kernel-control.mjs "$state_dir" init
node scripts/kernel-control.mjs "$state_dir" status
node scripts/kernel-control.mjs "$state_dir" run preflight-1 check-panel
node scripts/kernel-control.mjs "$state_dir" run backend-1 codex-version
node scripts/kernel-control.mjs "$state_dir" show preflight-1
```

- 每条命令短时持有控制权，包含 status 和 show，重新取得所有权会递增 epoch。运行中其他进程不能接管。不得使用内嵌 Engine 或 Desktop 的现有目录。
- check-panel 执行本包 index.js 的语法检查。codex-version 依照本包 CLI 解析顺序探测版本，可能与终端 PATH 不同。两者都不调用模型。
- 同一 ID 和任务返回原结果，重新检测必须用新 ID。同 ID 换任务拒绝。先保存预留，再启动子进程，确认退出后保存结果。运行进程收到 SIGINT 或 SIGTERM 会请求终止直接子进程，上述两项检查超时为 15 秒。只有预留而没有结果时返回 unknown，须另行核对，不能据此认为已经退出。成功返回 0，任务失败、取消、超时或未知返回 2，控制错误返回 1。
- [自动化](../../../lib/live/orchestration-control.test.js)覆盖独立进程重启回读、冲突、双控制者、仅预留和停止。尚无长期运行的服务、跨进程停止指令、旧数据迁移和宿主交接。后续先绑定受信配置、核验后端与预算，再演练运行中重启和外部动作核对。

### 固定模型任务中断与恢复

仅在获准使用本机 Codex 凭据和额度时运行。沿用上面初始化的临时目录。在空工作目录以只读、临时会话执行固定算术题，探测版本超时 10 秒，模型调用超时 90 秒。每次实际执行都可能计费。

```sh
node scripts/kernel-control.mjs "$state_dir" run probe-1 codex-probe
# 出现 MODEL_STARTED 后按 Ctrl+C 并等待退出，再用同一目录核对
node scripts/kernel-control.mjs "$state_dir" show probe-1
node scripts/kernel-control.mjs "$state_dir" resume probe-1
```

MODEL_STARTED 表示首个标准输出。只有原回执为 cancelled 或 timeout 且 exitConfirmed 为真时才允许恢复。恢复以新 Run 重做同版本固定任务，保留原请求和预留序号。重复恢复同一父请求只回读已有后继。若后继再次中断，使用后继 ID 核对。若控制进程被强杀且仅留预留，状态为 unknown，禁止盲重试。没有用量报告时保留 null。验收记录见 [E-RESUME](../../ac-orch-progress.md#e-resume)。

### 受信配置、预算与结果产物（schema 3）

2026-12-18 续片把独立控制入口从固定任务扩展为一次性受信配置、持久预算与可核对产物。schema 升到 3：新增 `kernel_policy`（单一不可静默改写配置）与 `kernel_runs`（每次运行的预留、结算、用量与产物引用）；schema 1 / 2 都须显式 `upgrade: true`，从 v1 先补回执表再建 v3 表，从 v2 仅补 v3 表，中断升级仍整体回滚。状态目录允许存在私有 `artifacts/` 目录，打开时核对属主、权限与无链接别名。

```sh
node scripts/kernel-control.mjs "$state_dir" configure /absolute/policy.json
node scripts/kernel-control.mjs "$state_dir" status
node scripts/kernel-control.mjs "$state_dir" run probe-2 codex-probe
node scripts/kernel-control.mjs "$state_dir" artifact probe-2
```

受信配置须为当前用户所有、非符号链接且不可被他人写入的绝对路径文件，JSON 最大 64 KiB，经严格解析与规范化摘要保存。支持字段仅有：

- `allowedTasks`：`check-panel`、`codex-version`、`codex-probe` 的子集，拒绝未知任务与重复项。
- `maxRuns` 限制受控运行次数。旧配置中的 `maxTokens` 保留以校验策略摘要，不参与准入。
- `backend.codexVersion`：可选固定 Codex CLI 版本；模型任务探测到的版本不一致时在调用模型前失败。

首次安装 `configure` 后，同内容重提幂等，不同内容拒绝（409）且不改在用配置；有遗留预留时拒绝安装。默认（无配置行）仍允许全部固定任务且不限额，保持旧控制目录可用。

- **预算**：claim 与回执同事务先检查允许任务与预算、插入 `reserved` 运行行，再启动子进程；未获准入时不写回执、不产生运行记录。完成回执同事务结算为 `consumed` 或 `unknown` 并登记产物。`maxRuns` 计全部预留/已耗/未知运行；模型退出未知时暂停后续模型调用。缺失用量只计入 `unreportedRuns`。新控制者打开目录时把旧 ownerEpoch 遗留的 `reserved` 行转为 `unknown` 并保持占用。
- **产物**：每次完成运行把规范化结果（任务、状态、答案/版本/用量/错误与时间）原子写入 `artifacts/<sha256>.json`（目录 0700、文件 0600），并在完成回执登记 `{ref, sha256, bytes, mediaType}`。`artifact <runId>` 重新读取并核对路径、权限、字节数、摘要与规范 JSON；缺失或篡改拒绝。产物写入失败时记录 `artifactError`，运行预算仍正常结算。模型答案仍仅限固定算术题，不代表真实业务产物。
- **未完成**：旧 Engine JSON 的只读预览、快照迁移、兼容入口守卫与回滚门槛见下节；兼容执行层、长期服务、跨进程停止或服务重启演练、真实业务后端配置与真实业务产物仍未实现。完整 AC-ORCH-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：本轮新增配置限定/幂等/冲突、maxRuns、旧 Token 上限无效、未上报用量不阻塞、版本不匹配前置拒绝、运行产物读取与篡改反例、接管遗留预留转 unknown、schema v2→v3 升级及 artifacts 目录权限测试。全量 Host 2223/2223、发布工具 12/12，完整 gates 通过；Node 24.22.2。真实 Codex 模型中断与恢复记录沿用上节，不宣称本轮重新调用真实模型。

### 旧 Engine JSON 预览、迁移与兼容入口守卫（schema 4）

2026-12-18 续片把独立目录接到停写后的旧 Engine 状态目录：只读预览与一致性快照、一次性显式迁移、可核对的回滚门槛，以及内嵌 Engine 的兼容入口守卫。schema 升到 4，新增 `kernel_migrations` 表记录迁移身份（快照摘要、清单摘要、源目录、条目数与字节数、完成/回滚状态）；schema 1/2/3 都须显式 `upgrade: true`（v3→v4 仅补表并保留既有运行）。状态目录允许存在私有 `legacy/` 目录（与 `artifacts/` 同样的属主、权限与无链接检查）。

```sh
node scripts/kernel-control.mjs "$state_dir" preview-legacy /absolute/legacy-source
node scripts/kernel-control.mjs "$state_dir" migrate-legacy /absolute/legacy-source
node scripts/kernel-control.mjs "$state_dir" verify-migration
node scripts/kernel-control.mjs "$state_dir" status
node scripts/kernel-control.mjs "$state_dir" rollback-migration "试点暂停，回到旧目录"
```

- **预览（只读）**：源目录须为当前用户拥有且不可被其他用户写入的普通目录。按已知 Engine 状态材料生成排序后的文件清单与 SHA-256 快照摘要：`live.json`、`live-state.json`、`goals.json`、`coordination.json`、`roles.json`、`worker-bots.json`、`inbox.json`、`notify.json`、`operations.json`、`acceptance.json`、`signal-log.json`、`shadow-samples.json`、`goal-access.json`、`backend-verify.json` 以及 `workflow/`、`evidence/`、`artifacts/`、`live-history/`、`patches/` 与 `*.corrupt-<n>.json` 备份；`*.token`、`worktrees/`、`bot-notes/`、`runs/`、`worker-results/` 不复制并在清单 `excluded` 记录原因；隐藏临时文件忽略；其他未识别条目、符号链接、损坏 JSON、不支持的 schema、阻塞台账、未知或摘要不符的模板、缺失依赖、在飞工单/Run/唤醒、`reserved`/`unknown` 预留均列为阻塞（`blockers`），预览退出码 2。预览输出计数（目标/工单/工作流台账与记录/协同/岗位与实例/旧 Bot/操作数与来源水位）、受影响仓库与群、`legacyBots` 历史身份与告警（例如旧配置仍 `enabled=true`）。源目录不被修改。
- **迁移**：`migrate-legacy` 先做只读预览（有阻塞时不创建目标目录并退出码 2），再持有目标目录排他锁、确认目标为空闲独立内核（无运行、受信配置、事件、回执与既有迁移行，否则 409 `KERNEL_MIGRATION_TARGET_BUSY`）、确认源与目标不重叠，然后把快照复制到 `legacy/state/…`（0600/0700，逐文件核对源未变化）、写 `legacy/manifest.json` 并重新校验完整清单与摘要，最后在同一事务写入 `kernel_migrations` 行后才返回。同一源快照重放幂等返回原迁移身份；另一快照写入同一目标被 409 `KERNEL_MIGRATION_CONFLICT` 拒绝；复制或校验失败保留已复制快照与 `legacy/failure.json`（阶段、错误码、消息、阻塞），不写完成行。
- **核对与回滚**：`verify-migration` 重读清单字节摘要、清单内快照摘要，并逐文件重算 `legacy/state` 的字节数与 SHA-256；缺失、多出、篡改清单或文件均报 503 `KERNEL_MIGRATION_CORRUPT`。`rollback-migration` 只在迁移后尚未产生任何受信配置、运行、事件或回执时允许：把迁移行标为 `rolled_back`（原因与时间），保留快照原件，不删除、不覆盖源目录；此后该目录拒绝新的运行/配置（409 `KERNEL_MIGRATION_ROLLED_BACK`）并拒绝再次迁移（`KERNEL_MIGRATION_CONFLICT`）。已有迁移后事实时回滚被 409 `KERNEL_ROLLBACK_BLOCKED` 拒绝，独立目录保持只读待处置；回滚的含义是回到未被触碰的旧源目录，而不是用旧备份覆盖新事实。
- **兼容入口守卫**：含 `kernel.sqlite` / `kernel-owner.sqlite` 的目录由 `kernelStatePresent` 识别，内嵌 `Engine.load()` 在任何存储读写或 reconcile 前拒绝并抛 `KERNEL_INDEPENDENT_MODE`；插件入口把该原因作为 503 返回而不是启动第二写者。反向同样保持：`openKernelStore` 仍拒绝含旧 Engine 材料的目录（`KERNEL_MIGRATION_REQUIRED`），不自动把插件切入独立模式。
- **未完成**：迁移只冻结快照与迁移身份；内核内尚无旧领域的兼容执行层（把旧 HTTP 调用代理到迁移后的旧台账、在内核内继续推进旧目标/工单、旧 Bot 正式映射为 `legacy-bot` 岗位快照并接回执行器），也没有带在飞任务的交接（在飞/未知会阻塞预览）。真实业务后端/产物、长期服务、服务重启与未确认退出仍未实测。完整 AC-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：新增只读预览计数/摘要/不改源目录、各阻塞注入（在飞工单与 Run、保留/未知预留、未知与摘要不符模板、缺失依赖、阻塞台账、损坏记录、未知条目、符号链接、不安全源目录）、显式迁移与幂等重放、篡改与不匹配、目标繁忙/冲突/重叠、回滚门槛与幂等、CLI 端到端、schema v3→v4 升级、内嵌 Engine 与插件入口拒绝内核目录等回归；Host 2267/2267、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；Node 24.22.2。真实业务后端/产物与服务重启沿用未验边界。

### 旧领域兼容层：只读投影、旧 Bot 岗位快照与确定性旧工单动作（schema 5）

2026-12-18 续片在迁移快照之上加入旧领域兼容层第一片。快照 `legacy/state/` 保持不可变证据，兼容事实只写内核 SQLite。schema 升到 5，新增 `kernel_legacy_roles`（旧 Bot → 不可变 `legacy-bot` 岗位快照）与 `kernel_legacy_actions`（确定性旧工单动作台账）；schema 1/2/3/4 都须显式 `upgrade: true`（v4→v5 仅补两张表并保留既有运行与迁移行）。

```sh
node scripts/kernel-control.mjs "$state_dir" legacy-state
node scripts/kernel-control.mjs "$state_dir" map-legacy-roles
node scripts/kernel-control.mjs "$state_dir" legacy-roles
node scripts/kernel-control.mjs "$state_dir" legacy-ticket act-0001 /absolute/input.json
node scripts/kernel-control.mjs "$state_dir" legacy-actions
node scripts/kernel-control.mjs "$state_dir" reconcile-legacy
```

- **只读投影（`legacy-state`）**：要求迁移已完成且 `verify-migration` 通过；已回滚的目录仍可只读查看（`migration.state: rolled_back`）。从快照读出目标（含 `workflowRef`）、工单（含 `workflow.key`/节点）、工作流节点、旧 Bot、旧 `roles.json` 岗位/实例、受影响仓库与群及计数，不写源目录也不改写快照；快照或清单被篡改按 `KERNEL_MIGRATION_CORRUPT` 拒绝。
- **旧 Bot 岗位快照（`map-legacy-roles` / `legacy-roles`）**：按旧 Engine `importLegacyBots` 相同映射把 `worker-bots.json` 的每个 Bot 规约为岗位内容（名称/摘要/工作类型/职责/技能/提示词/交付/后端/模型），以确定性角色 ID `R-legacy-<hash10>` 写入 `kernel_legacy_roles`，保存内容与来源摘要；重复映射幂等，已存快照与旧 Bot 定义不一致时 409 `KERNEL_LEGACY_ROLE_CONFLICT`，旧 Bot 定义不合法时 422 `KERNEL_LEGACY_ROLE_INVALID` 且不写任何行。**不创建任何实例**（`instances: []`）；旧 `roles.json` 里既有实例只作快照投影，不重新实例化。
- **确定性旧工单动作（`legacy-ticket` / `legacy-actions` / `reconcile-legacy`）**：动作 ID 须为 2–80 位 `[A-Za-z0-9._:-]`，输入只允许 `title`（必填）、`body`、`repoId`、`goalId`、`channelId`、`deliverable(change|report)`；确定性工单 ID 为 `tkt_<sha256(canonicalJson({schema,actionId,kind,input}))[:16]>`。分发前先查动作台账：同动作同输入返回原行且不重复执行，同动作异输入 409 `KERNEL_LEGACY_ACTION_CONFLICT`；再查迁移快照中是否已有确定性工单 ID 或 `ticket.workflow.key === 动作 ID` 的工单，命中则直接登记 `completed`（`result.reconciled: true`）而不执行；否则先落 `planned` 行，再由注入执行器（或后续内核内执行层）至多执行一次并结算 `completed`/`unknown`。执行器抛错或未确认都记 `unknown`，新控制者打开目录时把旧 `ownerEpoch` 的 `planned` 转 `unknown`（不盲重试）；`reconcile-legacy` 再按快照核对 `planned`/`unknown` 行，命中则完成，否则保持未决（`ok: false`、退出码 2）。第一片 CLI 尚无内建执行器，`legacy-ticket` 只做先查后登记；默认内核旧执行器见下节。
- **回滚门槛**：迁移后出现的岗位快照或旧动作行同样阻止 `rollback-migration`（`KERNEL_ROLLBACK_BLOCKED`）；回滚后兼容写命令一律 409 `KERNEL_MIGRATION_ROLLED_BACK`。
- **旧 HTTP 兼容代理**：`lib/orchestration/legacy-http.js` 在插件入口处理含内核存储的目录：`GET /superagent/api/engine/{status,goals,tickets,ticket/:id,roles,instances,bots}` 由兼容只读入口回答（`compat: legacy-http.v1`）；第一片非 GET 的 `/engine/*` 写调用返回 409 `KERNEL_COMPAT_READ_ONLY`（受控写代理见下节），其余查询 404 `KERNEL_COMPAT_ENDPOINT_UNKNOWN`。每次代理请求短时打开内核存储并成为控制者（递增 `ownerEpoch`，把旧 epoch 预留/计划转 `unknown`），与内核控制命令并发时按 `KERNEL_BUSY` 返回 503；未迁移的目录返回 409 `KERNEL_LEGACY_NOT_MIGRATED`。不创建 `live.json`/`live-state.json`，不启动内嵌 Engine。
- **后续已补（见下节）**：内核运行副本、默认旧工单执行器、旧工作流状态机推进与执行结果回写、非工作流旧目标轮次推进与旧 HTTP 写代理、程序节点真实执行、`full-verify`/`final-check` 内建执行与其余受控旧写路由；仍未完成旧 HTTP 其余写路由（工单改派、实例/协同/设置等）、带在飞任务交接、长期 HTTP 服务、DSH 桥与跨后端、真实业务后端/产物、服务重启与未确认退出实测。完整 AC-ORCH-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：新增 `lib/live/legacy-compat.test.js` 9 项（含子断言）：未迁移/篡改快照拒绝、只读投影、旧 Bot 岗位映射字段/幂等/冲突/非法定义/不造实例、确定性 ID 与输入校验、先查后发与幂等/冲突、执行器成功/抛错/未确认、快照确定性 ID 与动作键采用、接管转 unknown 与不重发、恢复对账、回滚门槛与回滚后拒绝写、CLI 端到端、旧 HTTP 代理与插件路由代理（只读 200、写 409、锁占用 503、未迁移 409）、schema v4→v5 升级；Host 2276/2276、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；Node 24.22.2。

#### 旧领域运行副本、旧状态机推进与旧执行器派发（schema 5 续）

2026-12-18 续片把兼容层从“先查后登记”推进到内核内运行：首次会写旧领域的兼容操作从验证过的快照一次性装配私有工作副本 `legacy/runtime/state/`（0700/0600，附 `legacy/runtime/runtime.json` 记录来源快照摘要与迁移 ID），之后状态机与旧执行器的写入只落在工作副本，`legacy/state/` 快照保持不可变并继续通过 `verify-migration` 核对。`legacy-state` 在副本存在时投影副本（`source: 'runtime'`），否则投影快照（`source: 'snapshot'`）。`openKernelStore` 对 `legacy/runtime` 与 `legacy/runtime/state` 做同样的私有目录校验；副本存在也会阻止 `rollback-migration`。

```sh
node scripts/kernel-control.mjs "$state_dir" legacy-ticket act-0001 /absolute/input.json
node scripts/kernel-control.mjs "$state_dir" advance-legacy
node scripts/kernel-control.mjs "$state_dir" legacy-settle TICKET_ID /absolute/outcome.json
```

- **默认旧工单执行器**：`legacy-ticket` 默认不再只是落 `planned`，而是由内核旧执行器把确定性工单写入工作副本 `live-state.json`（旧工单字段形状、`status: queued`、`routeSelection`、`origin`/`activity`、追加 `ticketOrder`）并结算动作为 `completed`；同动作/同确定性工单已存在时先采用不重复创建。服务层仍可用 `{ execute: null }` 只登记计划，或以自定义 `execute` 注入。进程崩溃遗留的 `planned`/`unknown` 动作在 `reconcile-legacy` 对账时也会在工作副本中按确定性工单 ID 或 `ticket.workflow.key` 找回并完成。
- **旧工作流状态机推进（`advance-legacy`）**：对工作副本里 `active` 的旧工作流目标使用纯 `nextActionOf` 计划：先按 `legacyNodeOutcome` 对账 `dispatching`/`running` 节点（报告节点需 `links.report.text` 正文，变更节点需冻结 `workflowHold.candidate.commit`，否则记 `failed` 与台账 `waiting` 停车；成功写 `outputDigest`/`outputs`/`summary`/`outputRefs` 并完成 intention）；再派发就绪 Bot 节点：动作键来自 `actionKeyOf`、确定性工单 ID 为 `tkt_<hash16>`（`kernel-legacy-workflow-ticket.v1`），工单先落工作副本再更新节点为 `dispatching`、写 `intention`/`attemptIds`/`inputDigest`、递增 `budget.tickets`；同 action key 的 ticket 已存在则复用（崩溃后不重复建单）。遵守台账 `budget.limits.tickets/iterations`（用尽转 `waiting`）、尊重旧 `live.json` 的 `paused`/`pausedDispatch`（暂停时不派发并在结果标 `paused`）。人工节点标 `waiting-human`；程序节点（`deliver/pr-ready/await-deploy/full-verify/...`）标 `waiting-external` 等待内核程序执行器，不伪造通过；全部节点成功时按旧终点规则写台账 `completed`+`endpoint`，并把目标标为 `done`/`verdict`/`endpoint` 与活动记录。服务层 `advanceLegacy({ execute })` 可注入旧执行器回调：回调返回结算结果后在同一调用内继续对账并推进下一节点（受 `maxPasses` 上限约束）；CLI 无回调，一次只派发到 `queued` 工单。
- **执行结果回写（`legacy-settle TICKET_ID /abs/outcome.json`）**：旧执行器向工作副本工单回写 `status`（受限定的旧状态集合）、可选 `report`（报告正文，最多 50,000 字符）、`candidate { commit, digest?, id? }`、`runId`、`error`。未知工单 404；终态工单相同结果幂等返回 `unchanged: true`，不同结果 409 `KERNEL_LEGACY_TICKET_CONFLICT`；非终态可推进，非法字段 400 `KERNEL_LEGACY_TICKET_INVALID`。
- **后续已补（见下节）**：非工作流旧目标轮次推进与旧 HTTP 写代理、程序节点真实执行、`full-verify`/`final-check` 内建执行与其余受控旧写路由；仍未完成旧 HTTP 其余写路由（工单改派、实例/协同/设置等）、旧 `roles.json` 岗位/实例并入新内核表、在飞任务交接、长期服务与真实业务后端/产物、真实服务重启与未确认退出实测。完整 AC-ORCH-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：新增 `lib/live/legacy-runtime.test.js` 7 项：运行副本一次性装配/私有权限/标记校验/快照不可变/回滚阻止/不安全副本目录拒绝、确定性旧工单派发与幂等、运行时工单恢复对账、无执行器单步派发与幂等、结算校验/幂等/终态冲突、报告与变更产物判定及失败停车、暂停开关与注入执行器单次推进、台账与目标完成、CLI 端到端（`legacy-ticket`/`advance-legacy`/`legacy-settle`/`legacy-state`）；同步更新 `lib/live/legacy-compat.test.js` 覆盖默认执行器与纯计划模式。Host 2283/2283、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；Node 24.22.2。

#### 非工作流旧目标轮次推进与旧 HTTP 写代理（schema 5 续）

2026-12-18 续片补上内核兼容层的两块：`advance-legacy` 现在同时推进工作副本中的非工作流旧目标（轮次/上限/阶段/工单证据），插件入口的旧 HTTP 代理在原有只读查询之外增加受控写白名单，把旧面板的三个写调用映射到内核兼容操作。

- **非工作流旧目标轮次推进（`lib/orchestration/legacy-goals.js`，由 `advance-legacy` 调用）**：对工作副本 `goals.json` 中没有 `workflowRef` 且非 `done`/`queued`/`stopped` 的目标按旧 GoalStore tick 的规则推进：统计本轮（`ticket.round === goal.round`）已结算工单（`accepted/ready/merged/deployed/failed/ci-failed/deploy-failed/closed/dismissed/stopped`）并按批次推进 `round`；检查轮次/每轮工单硬上限（轮次上限按已结算最高轮次 + 1，工单上限按本轮工单数），触发时置 `blocked` 与 `blockReason` 并写一次对应活动（`goals.activity.round-limit|ticket-limit|budget-limit`），上限放宽后自动回到 `active` 并写 `unblocked`；关联工单首次出现写 `ticket` 活动；人工验收工单（`links.acceptance.ok`）只为工单显式 `acIds` 与 `goal.specs.acIds` 交集标记 `passed`/`acSources`（不做自由文本 AC 猜测，内核兼容层不探测仓库规格）；失败工单按 `findingCategoryOfRun` 区分环境失败与代码缺陷，代码缺陷才把已通过 AC 降级为 `failed` 并转 `fixing`，同标题正文的失败复用 issue 并累计 `occurrences`；按仓库 `acceptance`（`merged`/`deployed`）识别终点证据、`uat_deployed_ok` 与 `all_acs_verified` 条件、`waiting-deploy`/`testing`/`fixing`/`verifying`/`verdict` 阶段；全部条件满足时目标置 `done` + `verdict` 活动（交付型 `verdict-delivery` 或 AC `verdict`）；每轮末尾按创建顺序提升无同仓活跃 loop 目标阻挡的 `queued` 目标（`promoted`）。没有 `doneWhen` 的目标保守地不自动收口；不探测仓库规格文件。
- **旧 HTTP 写代理（`lib/orchestration/legacy-http.js`）**：`POST /superagent/api/engine/ticket` 映射到 `legacy-ticket` 动作台账：请求体允许 `title/body/channelId/repoId/goalId/route.deliverable` 与可选 `requestId`/`actionId`（须 1–60 位 `[A-Za-z0-9._:-]`），动作 ID 为 `http-ticket-<requestId>` 或由规范化输入决定的 `http-ticket-<hash16>`（未带请求键时同内容幂等复用）；`route.backend` 等派发覆盖返回 400 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。`POST /superagent/api/engine/ticket/:id/accept` 写入工作副本工单 `links.acceptance`（按仓库验收模式校验：`merged` 需 merged/deployed 或 `verification.merged`，`deployed` 需 deployed），记录 `acceptance` 活动并支持 `intents`；`POST /superagent/api/engine/ticket/:id/dismiss` 仅允许旧可忽略状态（`failed/ci-failed/deploy-failed/queued/ready/awaiting-answer`）并写 `dismissed`/`dismissal`/`dismiss` 活动。accept/dismiss 相同内容重复提交幂等返回 `unchanged: true`，不同终态内容冲突 409；前置条件不满足分别返回 409 `KERNEL_COMPAT_ACCEPT_BLOCKED`/`KERNEL_COMPAT_DISMISS_BLOCKED`。其余非 GET 的 `/engine/*` 写调用统一 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`，不影响只读代理与 `KERNEL_BUSY`/`KERNEL_LEGACY_NOT_MIGRATED`/`KERNEL_MIGRATION_ROLLED_BACK` 行为；只读与写请求仍不创建内嵌 Engine 的 `live.json`/`live-state.json`。
- **后续已补（见下节）**：程序节点真实执行与其余受控旧写路由（`ticket/:id/stop`、`goal/:id/action` 的 stop/resume/close/cancel/ac.confirm）、`full-verify`/`final-check` 内建执行与更多旧 HTTP 受控写路由；仍未完成旧 HTTP 其余写路由（工单改派、程序槽位核对、实例/协同/设置等）、旧 `roles.json` 岗位/实例并入新内核表、在飞任务交接、长期服务与真实业务后端/产物、真实服务重启与未确认退出实测。完整 AC-ORCH-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：新增 `lib/live/legacy-http-write.test.js` 4 项（旧工单写代理的确定性动作/幂等/冲突/输入校验、验收与忽略的前置条件/幂等/冲突、未迁移/回滚/锁占用/不支持写路由拒绝、插件路由写请求体透传）并在 `lib/live/legacy-runtime.test.js` 增加 4 项非工作流目标推进测试（轮次推进/上限阻塞与放宽恢复/重复阻塞不重复活动、合并仓验收与显式 AC 通过后完成、失败 issue 去重/代码缺陷降级/工单与预算上限、排队目标提升）；更新 `lib/live/legacy-compat.test.js` 的旧写拒绝断言。Host 2291/2291、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；Node 24.22.2。

#### 程序节点真实执行与其余受控旧写路由（schema 5 续）

2026-12-18 续片把旧工作流中的程序节点接入内核程序执行器，并扩展旧 HTTP 受控写白名单。程序节点不再一律停在 `waiting-external`：内核直接核对候选、验证台账记录与证据工件、按 findings 与部署身份求值；需要外部平台副作用的动作通过注入钩子完成，缺证或未注入时如实等待/失败，不伪造通过。

- **内核程序节点执行器（`lib/orchestration/legacy-program.js`，由 `advance-legacy` 调用）**：
  - `gates`：要求实施节点已成功且存在冻结候选（节点输出、实施工单 `workflowHold.candidate` 或节点 `outputs.candidate`），输出候选与摘要；缺少候选记代码缺陷。
  - `validate-acs` / `verify-acs`：读取工作副本 `workflow/<goalId>/records/*.json`（校验文件名/JSON/`recordRefs` 完整性）并用纯 `evaluateAcs` 对照台账 `contract`（含 `target` 与环境）求值；核验 `evidenceRefs` 指向的 `artifacts/` 文件存在、非空及声明摘要/字节数；通过或带例外验收成功，失败记代码缺陷，其余（未收口/过期/缺证据）转人工等待。
  - `merge-findings`：解析测试节点工单报告中的 JSON findings（要求 target/environment 与契约一致），合并进台账 `findings`；报告格式或身份不符时把测试节点退回 `pending` 记 `report-invalid`；按路线区分业务歧义（等人）、环境故障（等外部）与代码缺陷并输出 findings/计数。
  - `deliver`：实施工单已是 `pushed/ci-pending/mr-open/merged/deployed/ci-failed/merge-blocked` 时直接成功；停在 `workflow-held` 时调用注入的 `programDeps.publish`（可返回状态对象或工单补丁，补丁合并回工作副本）；未注入时等待；发布抛错记环境失败 `publish-failed` 并停在 `waiting-external`，后续推进不自动重试远端副作用。
  - `pr-ready`：实施工单已 `merged/deployed` 直接以终点成功；已交付状态调用注入的 `programDeps.prReady`；未注入时等待；核对抛错/无结论保持等待。
  - `await-deploy`：按仓库 `acceptance`（`merged`/`deployed`）与实施工单状态判定；`deployed` 时核对部署记录身份（`state`/`deployJob`/`commit|sha`/`matchesHead`/契约 `target` 与 `environment`），成功把开放代码缺陷 finding 标 `fixed`；身份不符或尚未部署保持等待外部。
  - `full-verify` / `final-check`：优先通过 `programDeps.fullVerify` / `programDeps.finalCheck` 钩子执行；未注入时走内建执行（见下节）。
  - 程序节点结果统一经状态机落盘：成功写 `outputDigest`/`outputs`/`summary`/`outputRefs: program:<node>` 并完成 intention；`waitingHuman`/`external` 置 `waiting-human`/`waiting-external`；环境失败停 `waiting-external`；代码缺陷置 `failed` 并把台账转 `waiting`。
- **其余受控旧写路由（`lib/orchestration/legacy-http.js` / `legacy-runtime.js`）**：新增 `POST /superagent/api/engine/ticket/:id/stop`（排队工单转 `ready`+`stop` 标记，运行中写 `stopRequested`，等回答/终态 409 `KERNEL_COMPAT_STOP_BLOCKED`，同请求幂等 `unchanged`）；新增 `POST /superagent/api/engine/goal/:id/action` 白名单：`goal.stop`（置 `stopped`、写活动并向同目标排队/在飞工单发停止）、`goal.resume`（同仓有其他活跃 loop 目标时排到其后 `queued`，否则恢复 `active`）、`goal.close`（置 `done`、取消 `stopped`、写关闭活动，幂等）、`goal.cancel`（仅 `queued` 目标移除）、`ac.confirm`（仅非工作流目标：校验 AC 属于 `goal.specs.acIds`、目标未收口，写 `acResults`/`acSources`/`acEvidence`/`ac-confirm` 活动并即时重算 `all_acs_verified` 条件与详情；工作流目标 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`）。未知字段/值 400，未知目标 404，状态不允许 409 `KERNEL_COMPAT_GOAL_ACTION_BLOCKED`/`KERNEL_COMPAT_WRITE_UNSUPPORTED`；其余非 GET 旧写调用继续 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。
- **仍未完成**：旧 HTTP 其余写路由（工单改派、目标自主推进/规格自举/修正、程序槽位核对、实例/协同/设置等）、在飞任务交接、长期服务与真实业务后端/产物、真实服务重启与未确认退出实测。完整 AC-ORCH-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：新增 `lib/live/legacy-program.test.js` 4 项（gates 与 validate-acs 的通过/失败/过期等待及证据工件核对、merge-findings 合并与不合格报告退回测试节点、await-deploy 部署身份匹配/不一致与 findings 标记 fixed、deliver/pr-ready 本地状态/注入钩子/发布失败停车/合并仓本地终点、final-check 钩子与 converge 完成）和 `lib/live/legacy-http-write.test.js` 新增 2 项（工单停止按状态与幂等；目标 stop/resume/close/cancel/ac.confirm 白名单、排队恢复、错误与工作流目标拒绝），并扩展插件路由测试覆盖目标动作与工单停止；更新 `lib/live/legacy-runtime.test.js` 与 `lib/live/legacy-compat.test.js` 对程序节点推进后的预期。Host 2297/2297、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；Node 24.22.2。

#### full-verify/final-check 内建执行与更多旧 HTTP 受控写路由（schema 5 续）

2026-12-18 续片让旧工作流的部署后全范围验证与终检由内核直接执行，并继续把旧面板的本地写操作接入受控旧写白名单。`full-verify`/`final-check` 未注入钩子时不再只是等待：前者按仓库 `workflow.fullVerify` 配置执行真实命令并写入证据与验证记录，后者核对定向复验报告、人工发现处理、同版本新证据并完成 findings 收口；旧 HTTP 新增工单自动化、目标范围/通知/补证、工作流确认/例外/重试/发现处理与工作流人工 AC 确认。

- **`full-verify` 内建执行（`lib/orchestration/legacy-program.js`）**：要求实施工单存在且部署身份（`state`/`deployJob`/`commit|sha`/`matchesHead`/契约 `target` 与环境）可识别并具备部署批次身份；要求定向复验节点 `outputs.deploymentKey` 等于当前部署批次，缺失/变化时把 `re-verify` 与 `full-verify` 退回 `pending`（定向复验仍在飞时转人工等待）；按仓库 `workflow.fullVerify` 核对程序 AC 覆盖（拒绝契约外 AC、人工 AC 与缺口），在仓库路径内用 `runCommand`（或注入的 `deps.runCommand`）执行每条命令并传入 `SUPERAGENT_AC_TARGET/ENVIRONMENT/DEPLOYMENT_KEY`，输出经 `parseGateAcResults` 校验、工件写入运行副本 `artifacts/full-*.log`，逐 AC 用 `validateVerification` 校验后把 `verification` 记录追加到 `workflow/<goalId>/records/` 并更新 `recordRefs`（新文件 `lib/orchestration/legacy-records.js` 负责幂等追加与冲突拒绝）；退出码非 0/超时/被停止/证据不合契约按环境失败或等待处理，AC 失败记代码缺陷，未完成（`blocked`/`not-run`）等待外部；成功后输出 `deploymentKey`、逐 AC 计数与摘要。
- **`final-check` 内建执行**：核对 `full-verify` 的输出部署批次与当前部署一致（变化时重置 `re-verify`/`full-verify`）；解析定向复验报告 JSON 的 target/environment/checked/findings，缺失或错版本时把 `re-verify` 退回 `pending`（`report-invalid`）；合并 findings 并用 `readFindingResolutions` 校验人工处理决定原件；按业务/环境/代码缺陷分类等待或失败；从运行副本记录求值 AC 收口，核对部署与定向复验完成时间之后、同一 target/environment/部署批次的新验证证据或例外，最后把 fixed findings 在当前 target 上标 `verified` 并输出计数与 `endpoint: deployed`。`programDeps.fullVerify`/`finalCheck` 钩子仍可作为覆盖优先于内建执行。
- **旧 HTTP 写路由扩展（`lib/orchestration/legacy-http.js` / `legacy-runtime.js`）**：
  - `POST /superagent/api/engine/ticket/:id/automation`：按旧自动化规则规范化并合并（`heartbeat`/`schedule`/`off`、`nextAt`、上限与清零），写 `automation` 活动；非法时间 409 `KERNEL_COMPAT_TICKET_AUTOMATION_INVALID`，未知工单 404，非对象请求体 400。
  - `POST /superagent/api/engine/goal/:id/action` 新增：`goal.range`（`scope/env/mode/maxRounds/maxTickets`，轮次 1–20、工单 1–30，旧 budgetTokens 参数忽略；不探测规格，切 loop 需已有 `specs.acIds`；停止目标改范围按同仓活跃 loop 规则恢复或排队）；`goal.notify`（校验允许通知群与仓库映射，绑定/清除 `chatId`，同值幂等）；`ac.request-evidence`（工作流目标，校验契约修订/目标与 AC，追加 `evidence-request` 记录支持 `requestId` 幂等/冲突）；`workflow.confirm`（确认目标版本/环境，改变时递增契约修订并写 `confirm` 决定记录、更新 `workflowRef.contractRevision`）；`workflow.decide`（按当前验证求值的 `failureDigest` 校验并追加 `exception` 记录）；`workflow.retry`（把失败/阻塞/等待节点重置 `pending`、台账回 `active`，`requestId` 幂等/冲突）；`workflow.resolve-finding`（仅非代码缺陷，校验 `expectedFindingDigest`，写 `resolve-finding` 决定记录并把等待该发现的节点放回 `pending`）；`ac.confirm` 对工作流目标改为追加人工 `verification` 记录（支持 `evidenceRefs`/`requestId` 幂等/冲突）并返回回执。
  - 未知字段/值 400，未知目标/节点/发现/AC 404，状态或修订守卫 409；其余非 GET 旧写（工单运行/发布/CI/核对/合并修复/恢复/回答/追加要求/闸门/候选恢复/运行核对，目标自主推进/规格自举/修正，程序槽位核对，实例/岗位/协同/设置等）仍 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`。
- **关联状态机调整**：运行副本派发 `re-verify` 时把当前部署批次写入工单 `workflow.deploymentKey`；`legacyNodeOutcome` 在定向复验报告节点输出 `deploymentKey`，供内建 `full-verify` 匹配。
- **仍未完成**：旧 HTTP 其余写路由（工单改派，目标自主推进/规格自举/修正，程序槽位核对，实例/岗位/协同/设置等）、在飞任务交接、真实旧执行器进程、长期服务与真实业务后端/产物、真实服务重启与未确认退出实测。完整 AC-ORCH-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：新增 `lib/live/legacy-program.test.js` 2 项（真实 `runCommand` 执行 `workflow.fullVerify` 并写入工件/记录、converge@2 终检按部署与定向复验后新证据收口；无配置等待、命令失败退出码、定向复验报告缺 target 重置复验节点与缺部署批次重置复验/全检节点）和 `lib/live/legacy-http-write.test.js` 2 项（`goal.range`/`goal.notify`/工单 `automation`；`workflow.confirm`/工作流 `ac.confirm`/`ac.request-evidence`/`workflow.decide`/`workflow.retry`/`workflow.resolve-finding` 与修订递增/幂等/冲突/守卫），并扩展插件路由测试覆盖自动化与目标范围；更新 `legacy-compat.test.js`/`legacy-http-write.test.js` 的不支持路由断言。Host 2301/2301、发布工具 12/12、渲染 792 项通过（另跳过 1 项 UAT 归属夹具），完整 gates 通过；Node 24.22.2。

#### 旧 HTTP 工作流签收与验证记录导入受控写代理（schema 5 续）

2026-12-19 续片把旧 HTTP `POST /superagent/api/engine/goal/:id/action` 的受控旧写白名单补齐 `workflow.accept` 与 `workflow.validation.import`。两个动作全程在运行副本 `withRuntimeLock` 内执行，先校验白名单字段/状态/绑定与冲突预检，再写不可变原件并原子提交运行副本 `legacy/runtime/state`；不写根目录旧文件、不改迁移快照、不启动内嵌 Engine、不消耗模型或工单预算。

- **工作流签收（`workflow.accept`）**：白名单字段为 `expectedRevision`、`expectedTarget`、`expectedAcceptanceDigest`、`requestId`、`note` 并容忍被忽略的请求体 `actor`；操作者由服务端从受鉴权 peer 注入（直连兼容代理回退 `local-operator`），缺字段/类型错/未知字段 400，非工作流目标 409 `KERNEL_COMPAT_WRITE_UNSUPPORTED`，未知目标 404。仅 `validation-only` 模板且存在 human `accept` 节点、目标未 `done`/`stopped`/`queued`、契约已确认且目标存在、上游节点全部成功、无 specDrift（运行副本标记或 `goal.specs.digest` 与契约 `specDigest` 不符）、无不可豁免硬规则例外、AC 求值为 `passed` 或 `accepted-with-exceptions` 且期望修订/目标/验收摘要与原件重算一致时允许签收。决定 ID 由 `requestId` 确定性派生（`accept-<sha256(requestId)[:32]>`），原件含请求快照、操作者、目标、契约修订与验收摘要；写前写后重读决定与全部验证/例外原件并校验文件与 `recordRefs` 一一对应、完整元数据（id/kind/at/digest 非缺非空且与原件匹配）及摘要一致、按原件重算 `acceptanceSnapshotOf`，缺失/篡改/索引缺失或字段不全/未索引证据一律 409 待核对且不回填索引、不更新签收节点、不伪造回执。成功后更新 accept 节点（`outputDigest`/`decisionRefs`/`outputs(endpoint=report-delivered, acceptanceDigest, decisionRef)`/`summary`）、台账（`completed`/`report-delivered`/`outcome`/`acceptance`）与目标（`done`/`verdict`/`report-delivered` 与完成条件，只声明报告签收，不声明合并或部署）；同 `requestId` 同内容重放返回原决定 `replayed`、异内容 409；决定已落盘而台账未提交时同请求重放校验原件后补齐台账/目标且不生成第二份决定。
- **验证记录导入（`workflow.validation.import`）**：仅接受工作流目标且契约已确认/目标生效/未完成签收的目标，支持 `records` 或 `inputs`（`records` 优先）；逐条校验显式 `id` 格式、`kind=verification`、非空合法 `at`（缺失时确定性派生），并复用 `validateVerification` 校验 AC 在契约内与契约修订/规格摘要/目标/环境/AC 摘要绑定（不代填被测身份），整批任一错误 400 且不写任何原件或索引。每个 `requestId` 批次在台账 `recordBatches` 显式记录成员数、顺序、ID 与固定摘要；重放先校验记录扫描无不可修复的缺失/不可读/索引不符，再逐条读取批次成员原件核对 `requestId`/`requestIndex`/摘要/索引一致（索引缺失以外的原件缺失、不可解析、摘要或批次元数据不符均 409 `KERNEL_LEGACY_RECORD_CORRUPT` 零写入），最后比对请求批次条数与内容（缩短/扩展/内容变化均 409 `KERNEL_LEGACY_RECORD_CONFLICT` 零写入）、同 ID 内容复用与冲突、索引完整元数据后，逐个原子写 `workflow/<goalId>/records/<id>.json`（0600，不覆盖既有字节），再单次原子提交 `recordRefs` 与批次元数据并返回 `created`/`reused`、`records`、`recordRefs` 与 `replayed`/`unchanged`。同请求/同 ID 同内容重放不重写原件与状态（保留历史字节与 mtime），同键或同 ID 异内容 409 `KERNEL_LEGACY_RECORD_CONFLICT`；陈旧绑定/缺字段 400，已有索引缺原件、原件损坏或索引 kind/at/digest 缺失、为空、不符均 409 待核对且不以原件回填；崩溃遗留的完整孤儿原件不自动补账，仅显式同内容重放补齐索引并返回 `created=0`、原字节保持。
- **记录仓与求值一致性**：`legacy-records.js` 新增 `listLegacyRecords` 安全扫描、`writeLegacyRecordOriginal` 不可覆盖原子写与 `recordBatches` 批次元数据校验/写入，索引化记录须与 `recordRefs` 的 id/kind/at/digest 完整一致（缺失或为空也判待核对），未索引的验证/例外原件标记不可读以阻断签收；导入重放按批次元数据核对全部成员，缺件/损坏/元数据不符零写入拒绝；`legacy-program.js` 的 `evaluateLegacyVerification`/`final-check` 与 `legacy-state` 读取统一使用该完整性读取。插件路由鉴权、既有旧写路由与不支持的旧写 409 行为不回退；不升 `package.json` 版本、不改 `CHANGELOG.md`、不改 `client/src` 与构建产物。

验证：`lib/live/legacy-http-write.test.js` 25 项覆盖 `workflow.accept` 正常签收/重放/冲突/字段与快照守卫/决定篡改、不完整或错配 `recordRefs` 拒绝且不回填、非工作流/模板/上游/停止/硬规则/缺件/未索引证据/崩溃重放，`workflow.validation.import` 正常导入/重放/冲突/整批原子/派生 ID/孤儿修复/缺件损坏/不完整索引拒绝、同 `requestId` 缩短或扩展批次 409 零写入、完整导入后删除或损坏成员原件及元数据篡改的原批/缩短批 409 零写入、非工作流与未确认目标，以及插件路由 goal access、peer 操作者注入与文档碎片同步；`legacy-program.test.js`、`legacy-runtime.test.js`、`legacy-compat.test.js` 与 `shared-constraints.test.js` 回归通过；Host 测试 2375/2375。changelog 碎片与本文件/进度/交接文档同步更新，`package.json` 版本与 `CHANGELOG.md` 未改。

2026-12-19 加固：`workflow.accept` 的 `expectedRevision` 仅接受数字或非空数字字符串，数组/对象/布尔等类型 400 且不写决定；`workflow.validation.import` 在整批校验前拒绝运行副本 `ledger.specDrift` 或 `goal.specs.digest` 与契约 `specDigest` 不符的规格漂移（409 零写入）；跨 `requestId` 复用同 ID 同内容原件时 `recordBatches` 记录原件的 `originRequestId`/`originRequestIndex`（正常成员形状不变），支持 `created=0` 复用且重放与混合批次保持幂等、历史原件字节与时间不变。`legacy-http-write.test.js` 增至 28 项（新增 3 项先红后绿）。

### 独立内核目标访问策略变更入口

2026-12-19 续片补上独立内核目录的目标访问授权变更入口，沿用既有 `goal-access.json` version 1 语义与 HTTP 读取边界，不新增 Web UI、业务路由或数据库 schema。

```sh
node scripts/kernel-control.mjs "$state_dir" access-show
node scripts/kernel-control.mjs "$state_dir" access-set /absolute/policy.json
```

- **命令与校验**：`kernel-control.mjs` 增加 `access-show`（2 参）与 `access-set`（3 参），`KernelControl` 增加 `accessShow()` / `accessSet(input)`。输入文件固定为 `{operator, reason, policy}`，操作者与原因必填；输入文件先以 `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` 单次打开（FIFO 等非普通文件不阻塞并立即拒绝），经 `fstat` 校验普通文件、当前用户所有、不可被组/其他写入，再以固定 64 KiB+1 字节缓冲循环读取（`fstat` 后文件增长竞态仍以 64 KiB 上限拒绝，不整文件读入内存）。策略严格为 v1：`version` 恒为 1、`goals` 为普通对象、goal ID 非空、peer 列表为去重且无首尾空白的非空字符串数组（允许空数组表示全部拒绝），可选 `requiredTaskCancellers` 同规则校验；未知顶层/策略字段、坏结构、重复或非法 peer 均以 `KERNEL_ACCESS_INPUT_INVALID` 拒绝。输入省略 `requiredTaskCancellers` 时继承当前有效策略，显式 `{}` 清空，空映射规范化为省略。共享纯规则在 `lib/goal-access-policy.js`，Host HTTP `lib/live/goal-access.js` 同步复用，坏策略继续 503 失败关闭。
- **单控制者与生效位置**：两个命令均要求迁移已完成且未回滚，未迁移返回 `KERNEL_LEGACY_NOT_MIGRATED`，已回滚返回 `KERNEL_MIGRATION_ROLLED_BACK`，关闭/失效句柄沿用 `KERNEL_CLOSED`/`KERNEL_FENCED`，锁占用沿用 `KERNEL_BUSY`；全部读写在同一控制者排他锁内完成并串行化。实际变更只写私有运行副本 `legacy/runtime/state/goal-access.json`（目录 0700、文件 0600，临时文件写入并 fsync 后原子替换、目录 fsync），按需复用既有验证过的运行副本装配入口，不在根目录写旧 Engine `goal-access.json`，不改 `legacy/state` 快照、清单、工单、Run 或迁移快照；规范策略相同（键序与 peer 顺序无关）直接幂等返回 `changed: false`，不写文件、不增审计、不装配运行副本。若根目录存在有效策略，`access-show` 报告该实际来源（revision 0），`access-set` 以 `KERNEL_ACCESS_SHADOWED` 拒绝写入被遮蔽的位置而非写无效文件。
- **审计与恢复**：私有 `lib/orchestration/access-policy.js` 维护追加式审计账本 `goal-access-ledger.json`（`version`、`revision`、`policyDigest` 与 entries；每条含 `revision`、`at`、`operator`、`reason`、`beforeDigest`、`afterDigest`、前条摘要 `prevDigest` 与自身摘要 `digest`，无更新/删除入口）与提交日志 `.goal-access-journal.json`（旧/新摘要、新规范策略与待追加审计）。提交顺序为日志落盘 → 原子替换策略 → 替换账本 → 删除日志；下次 show/set 在锁内恢复：策略仍是旧摘要则丢弃日志，已是新摘要则补齐缺失审计后删日志，出现第三种摘要、日志损坏或账本链不符返回 `KERNEL_ACCESS_RECOVERY_REQUIRED` 失败关闭；坏策略返回 `KERNEL_ACCESS_POLICY_CORRUPT`，账本损坏或与策略摘要不符返回 `KERNEL_ACCESS_LEDGER_CORRUPT`，均不静默覆盖。`access-show` 返回策略、来源相对路径、规范摘要、revision 与完整审计历史；`access-set` 返回 `changed`、`revision`、`digest` 与本次审计；无策略时为 revision 0、空策略与空审计。
- **读取边界**：插件 HTTP 与 `canCancelRequiredTask` 每次重读策略文件，`goal-access.js` 仍按根目录 → `legacy/runtime/state` → `legacy/state` 解析并从运行副本/快照 `live-state.json` 解析工单/Run 目标归属；`access-set` 后已认证 Peer 与旧链接立即受约束（未授权目标 404、跨目标全局响应 403、坏策略 503），撤权后旧链接不可读，重启后保持；无策略沿用宿主认证边界，独立模式 `live-state.json` 归属与 `canCancelRequiredTask` 行为不回退。实际变更后运行副本存在，沿用既有规则阻止回滚。

验证：新增 `lib/live/kernel-access.test.js` 6 项覆盖 access-show/access-set 授予、收紧、`goals:{}` 恢复、`requiredTaskCancellers` 继承/清空、键序与 peer 顺序幂等且审计不增、revision 与不可变审计回读、坏结构/非法 peer/未知字段/超大与不安全输入文件拒绝、锁占用/关闭句柄/未迁移/回滚/根遮蔽拒绝、坏策略/坏账本/待恢复日志各拒绝分支与崩溃恢复（策略替换前丢弃、替换后补账、已记账重放、第三摘要失败关闭）、迁移目录插件路由即时生效/撤权/坏策略 503/重启保持、根目录无旧文件与快照/manifest 未变、`live-state.json` 工单/Run 归属与 `canCancelRequiredTask` 回归，以及 changelog 碎片与 A0/进度文档更新检查。Host 全量 2333/2333、发布工具 12/12、渲染 791 项通过（另跳过 1 项 UAT 归属夹具），语法/构建一致性/词条/类型/checkJs/文档/方法检查通过；不升 `package.json` 版本、不改 `CHANGELOG.md`、不改 `client/src` 与构建产物。


#### 旧 roles.json 岗位定义与实例并入内核（schema 6）

2026-12-19 续片把迁移快照 `legacy/state/roles.json` 的旧岗位定义与 Agent 实例按原 ID 以不可变快照并入内核 SQLite。schema 升到 6，新增 `kernel_legacy_role_defs`（岗位 ID、名称、来源、状态、`legacyBotId`、当前版本、规范摘要、完整原始快照、来源快照摘要、导入时间）与 `kernel_legacy_instances`（实例 ID、角色与版本、目标/协同作用域、状态、`effectiveBrief` 冻结说明、完整原始快照、摘要、来源摘要、导入时间）；两表由 BEFORE INSERT（重复主键，阻止 `INSERT OR REPLACE`/upsert 覆盖）/BEFORE UPDATE/DELETE 触发器拒绝改删与覆盖，行只增不改不删。schema 1–5 都须显式 `upgrade: true`（v5→v6 仅补两表并保留既有运行、迁移与兼容行）。

```sh
node scripts/kernel-control.mjs "$state_dir" merge-legacy-roles
node scripts/kernel-control.mjs "$state_dir" legacy-roles
node scripts/kernel-control.mjs "$state_dir" legacy-state
```

- **合并入口（`merge-legacy-roles` / `KernelControl.mergeLegacyRoles`）**：要求迁移已完成且未回滚（未迁移/已回滚 409）；固定读取迁移清单校验通过的快照 `legacy/state/roles.json`，即使 `legacy/runtime/state/roles.json` 存在也不改读运行副本。整份文档先只读校验再进入单事务查重写入：岗位校验 `schemaVersion=1`、唯一非空 ID、来源（`builtin/user/coordination/legacy-bot`）、状态（`draft/active/disabled/removed`）、`currentVersion` 与整数版本列表、每版 `content` 与 `sha256(canonicalJson(content))` 摘要匹配、草案 `draft`、`audit`、`legacyBotId` 等；实例校验 ID、`roleId`/`roleVersion` 引用与版本存在、`scope`（目标或协同）、状态、`effectiveBrief` 冻结说明（角色/版本/摘要一致）、任务（状态/工单/证据引用/继任标记）、Run、事件、`handoffFrom`/`handoff`/`replacedBy`/`exitedAt`/`exitReason`。非法定义返回 422 `KERNEL_LEGACY_ROLES_INVALID`（附 `problems`）且零写入；缺 `roles.json` 视为无旧岗位并成功返回空结果；坏 JSON/篡改快照沿用 503 `KERNEL_MIGRATION_CORRUPT`。
- **幂等与冲突**：同 ID 同规范内容重放计入 `existing` 不重复写入；同 ID 异内容/版本/摘要或岗位 ID 与 `legacy-bot` 快照（或反向映射）碰撞返回 409 `KERNEL_LEGACY_ROLES_CONFLICT` 并汇总冲突、整批拒绝（零部分写入）。不新建岗位版本或实例、不补造字段、不改写快照/运行副本或根目录旧文件。
- **只读投影与来源**：`legacy-roles`/`legacy-state` 与插件 `GET /superagent/api/engine/roles|instances` 合并 `legacy-bot` 与 `legacy-roles` 岗位及旧实例，逐项标记 `source: legacy-bot|legacy-roles`（岗位另记原始 `roleSource`），返回完整岗位（`versions`/`draft`/`audit`/`legacyBotId` 等）与实例（角色版本、作用域、状态、冻结说明、任务、Run、事件、退出/继任），保留既有 `roles`/`instances`/`snapshotRoles`/`snapshotInstances`/`mappedRoles` 形状并加法扩展 `legacyBotRoles`/`legacyRoles`/`legacyInstances` 与计数（`roles`/`instances`/`legacyBotRoles`/`legacyRoles`/`legacyInstances`）；旧 HTTP `GET engine/roles` 保留 `roles: mappedRoles`、`instances: []`，`GET engine/instances` 保留 `instances: snapshotInstances`（旧快照 `{id, roleId}` 形状），合并后的完整内核投影经加法字段 `legacyBotRoles`/`legacyRoles`/`legacyInstances` 返回。读取每行重验 `raw_json` 与规范摘要/列一致性，篡改或损坏以 503 `KERNEL_LEGACY_ROLES_CORRUPT` 失败关闭；投影只读，不写表、文件或快照。
- **回滚门槛与不可变**：新表行计入迁移目标忙碌检查与回滚门槛，`merge-legacy-roles` 之后 `rollback-migration` 返回 409 `KERNEL_ROLLBACK_BLOCKED`；回滚后的目录仍可只读投影，但合并写返回 409 `KERNEL_MIGRATION_ROLLED_BACK`。既有内核写命令与旧兼容写命令不改动两表，直接 SQL UPDATE/DELETE 或 `INSERT OR REPLACE`/upsert 覆盖也被触发器拒绝。

验证：新增旧岗位/实例合并回归覆盖 v5→v6 显式升级与触发器不可变（含 `INSERT OR REPLACE`/upsert 拒绝覆盖）、v1–v5 升级路径保留已有数据、真实 `RoleStore` 产出的岗位（active 多版本/draft/disabled/removed/legacy-bot）与实例（目标/协同作用域、任务与工单引用、Run、事件、退出与继任）按原 ID 完整并入、同快照幂等重放、岗位/实例/跨来源冲突 409 零部分写入、16 类非法定义 422 零写入、缺 `roles.json` 空结果、篡改快照与坏存储行 503、运行副本存在时仍从快照导入、合并阻止回滚与回滚后只读、迁移目标忙碌计入新表、既有内核/兼容写不改两表、CLI `merge-legacy-roles` 与 `legacy-roles`/`legacy-state` 输出、插件路由与旧 HTTP 代理投影及 503 映射（旧 `instances`/`roles` 快照形状不回退、加法字段返回完整投影）、changelog 碎片与文档更新；`node --test lib/live/legacy-compat.test.js` 37/37、`node --test lib/live/*.test.js` Host 2362/2362、`node --test scripts/release.test.mjs` 12/12、`node scripts/render-check.mjs` 通过（另跳过 1 项 UAT 归属夹具）、`node scripts/gates.mjs` 15/15 通过；Node 24.22.2。不升 `package.json` 版本、不改 `CHANGELOG.md`、不改 `client/src` 与构建产物。

#### 旧 HTTP 工单运行、发布、修订、关卡、回答、恢复与运行核对写代理（schema 5 续）

2026-12-19 续片把旧面板剩余的工单动作写路由接入受控旧 HTTP 写代理。请求只登记为内核运行副本中的确定性意图/决定/审计，不启动内嵌 Engine、不执行 git/模型/命令/工作树/推送或外部副作用，也不伪造成功状态；运行副本仍由既有旧执行器或 `advance-legacy` 消费、`legacy-settle` 回写。

- **路由与字段白名单（`lib/orchestration/legacy-http.js`）**：新增 `POST /superagent/api/engine/ticket/:id/{run,publish,revision,gate,answer,resume,acknowledge-run}`。所有请求体须为 JSON 对象，拒绝未知字段与 `route` 覆盖（400 `KERNEL_COMPAT_WRITE_INVALID`/`KERNEL_COMPAT_WRITE_UNSUPPORTED`），支持可选 `requestId`/`actionId`（须一致且为 1–60 位 `[A-Za-z0-9._:-]`）。`run` 仅接受 `dryRun/backend/bot/wait`；`publish` 仅 `commitMessage/wait`；`revision` 仅必填 `text`（去空白非空且 ≤4000）；`gate` 仅 `action(release|retry|stop)/note/wait`；`answer` 仅去空白非空且 ≤4000 的 `answer`；`resume` 仅可选 `runId`；`acknowledge-run` 要求 `runId` 与非空 `reason`（≤500）并可选 `by`。动作键由显式 `requestId`（`http-ticket-<requestId>`）或规范化 `route+ticketId+payload` 的 SHA-256 摘要（`http-ticket-<hash16>`）决定；新登记返回 202，同内容重放返回 200 并带 `replayed:true`/`unchanged:true`，同键异内容 409 `KERNEL_LEGACY_ACTION_CONFLICT`；未知工单 404 `KERNEL_LEGACY_TICKET_UNKNOWN`。响应保留 `ok/compat/schema/ticket/intent/actionId` 与队列状态；错误沿用中文消息与稳定 code。
- **运行副本事务与账本（`lib/orchestration/legacy-runtime.js`）**：`legacyTicketWrite` 在 `withRuntimeLock` 内读取运行副本 `legacy/runtime/state/live-state.json`，先按动作键查 `legacyHttpIntents` 账本（同键同摘要直接回放，先于状态守卫；异内容 409），再校验工单状态前置，最后把工单变更、活动与意图账本同次原子写回；重启后仍可查重回放，失败不留半写状态。`legacy/state/` 快照保持字节不变，根目录不创建 `live.json`/`live-state.json`，不启动内嵌 Engine。
- **各路由语义**：
  - `run`：未知工单 404；待核对中断运行（`status=interrupted` 且 `interruption.canResume=false` 且未写 `links.runChecks`）409 并带 `runId`/`reason`；忙碌、`gate-blocked`、终态或 `awaiting-answer` 409 `KERNEL_COMPAT_TICKET_WRITE_BLOCKED`；可运行工单写活动并推进 `queued` 待执行。
  - `publish`：仅旧可发布状态 `ready/failed/pushed/ci-failed/deploy-failed/closed` 接受，其余（含忙碌/未就绪/已合并部署）409；同样拒绝未核对中断运行；登记发布意图并推进 `queued`。
  - `revision`：校验必填 `text` 后追加 `revisions`（含 `id/at/text/actorKind`）与 `revision` 活动并推进 `queued`；忙碌、终态、已验收或已忽略工单 409。
  - `gate`：仅 `gate-blocked` 接受，写 `links.gateDecision` 与 `resume` 活动；`release`/`retry` 推进 `queued`，`stop` 仅记录人工停止决定（工单置 `failed`，清除 `pendingGate`，不改 `runs`）。
  - `answer`：仅 `awaiting-answer` 接受，追加 `answers`（最近 20 条，问题/回答/时间）、删除 `pendingQuestion`、写 `answer` 活动并记录重跑意图，推进 `queued`。
  - `resume`：忙碌/终态 409；按工单 `runId` 或运行台账查找 `interrupted`/`stopped` 可恢复运行，校验 `runId` 匹配与 `interruption.canResume!==false`，通过后写 `resume` 活动并推进 `queued`。
  - `acknowledge-run`：要求工单 `runId` 与请求 `runId` 一致且运行是 `interrupted` 且 `canResume===false`；首次写 `links.runChecks[runId]`（`runId/by/reason/at`）与 `run-check` 活动，绝不修改 `runs`/工单状态/中断历史；重复同内容回放 200，已核对运行的其他请求返回 200 `already:true` 与首次回执，不改写链接或活动。
- **鉴权与兼容**：插件入口现有同源、`x-superagent-request` 与 goal access 检查保持不变，代理透传 `actor`（`acknowledge-run` 的 `by` 缺省回退 peer 或 `local-operator`）；其余既有旧写路由与不支持的旧写路由 409 行为不回退；不修改 `client/src`、i18n 或客户端构建产物，不升 `package.json` 版本、不改 `CHANGELOG.md`。

验证：`lib/live/legacy-http-write.test.js` 新增 3 项并更新既有不支持路由断言，覆盖七条路由的合法 202/重放 200、未知字段与 `route` 覆盖 400、未知工单 404、忙碌/终态/未就绪守卫 409、`requestId`/内容幂等、同键异内容 409、重启后重放与 `legacy-settle` 回写、gate 三种决定、answer 重跑、resume 可恢复性、acknowledge-run 审计且不改 `runs`、`legacy/state` 快照不变、无内嵌 Engine 文件、插件 goal access 与请求头/同源边界；`lib/live/legacy-compat.test.js` 同步改为断言真正的未支持路由。

验证结果：`node --test lib/live/legacy-http-write.test.js` 15/15、`node --test lib/live/legacy-compat.test.js` 通过、`node --test lib/live/*.test.js` Host 2365/2365、`node --test scripts/release.test.mjs` 12/12、`node scripts/render-check.mjs` 通过、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs` 均通过；Node 24.22.2。真实 Host 重启与真实旧执行器消费不在自动化范围，仍未验证。

#### 旧状态迁移在飞任务显式接管（AC-LEGACY-INFLIGHT-HANDOFF）

2026-12-19 续片为 `migrate-legacy` 增加带在飞任务的显式接管路径（规格见 `docs/specs/use-cases/a0-legacy-inflight-handoff.md`）。默认行为不变：存在任一在飞工单、开放预留、运行中唤醒或未结束实例 Run 且未显式选择接管时仍以 `KERNEL_MIGRATION_BLOCKED` 阻塞，普通无在飞迁移错误码与行为不回退。

- **预览与接管清单（`lib/orchestration/legacy.js`）**：`previewLegacyState` 保留原 `blockers`，新增 `inflight` 与 `handoff`（`schema: legacy-inflight-handoff.v1`，绑定 `sourceRoot`、`snapshotDigest`，逐项含 `type(ticket|reservation|wakeup|instance-run)`、稳定 `id`、`sourcePath`、`originalState`、规范 `snapshot` 与 `snapshotDigest`，以及清单规范摘要 `digest`）；只读，不创建目标目录。
- **显式迁移与校验**：CLI 为 `migrate-legacy <source> --allow-inflight <manifest.json>`，Host/service 为 `migrateLegacy(source, { allowInflight: true, handoff })`。仅接受显式 `allowInflight: true` 且清单与重新预览结果逐项一致；未知选项/非法布尔/仅提交清单未授权返回 400 `KERNEL_OPTIONS_INVALID`，清单顶层或项含未知/多余字段、缺项、多项、篡改、摘要或源不符返回 409 `KERNEL_MIGRATION_HANDOFF_MISMATCH`，源在预览后变化返回 `KERNEL_MIGRATION_SOURCE_CHANGED`，拒绝时零写入、不创建完成迁移行、不缩短原快照。清单写入 `legacy/manifest.json` 与迁移记录 `summary_json`（`handoffDigest`、项数与类型计数），`verify-migration` 重算规范摘要并核对 manifest 与记录；同快照重放须同清单才幂等，异快照或异清单冲突；空接管清单不阻断回滚，存在实际接管项时 `rollback-migration` 返回 `KERNEL_ROLLBACK_BLOCKED` 并保留快照与运行副本。
- **运行副本冻结与旧写入隔离（`lib/orchestration/legacy-runtime.js`）**：首次装配将接管项冻结为 `unknown`：工单置 `status: unknown` 且标记 `handoff`，工作流节点停 `waiting-external`（`workflow.handoff-unknown`），协调/工作流预留与工单预算保持原占用份额不释放，协同唤醒与实例 Run 置 `unknown`，不自动重放、不释名额、不伪造成功。marker 记录 `handoffDigest`，与快照/清单不符返回 `KERNEL_LEGACY_RUNTIME_CORRUPT`；marker 缺失时仅当现存运行副本与冻结种子逐字节一致才丢弃重装配，已含核对/结算事实一律拒绝丢弃。旧控制者仍受内核独立模式排他锁、`ownerEpoch`/fencing 与运行副本私有所有权拒绝写入。
- **受控核对与恢复闭环**：`scripts/kernel-control.mjs` 新增 `reconcile-handoff <input.json>`，`KernelControl.reconcileHandoff(input)` 校验 `requestId/itemId/outcome/actor/reason`（可选 `report`），仅接受已冻结的接管项：工单复用 `legacy-settle` 结算路径，工作流程序/尝试预留复用既有槽位核对并把节点放回 `pending`，协调预留、唤醒与实例 Run 按允许结论转终态；写入 `legacy/runtime/state/handoff-reconciliations.json` 不可变账本，同 `requestId` 同内容幂等、异内容或已按其他请求决定的项返回 409 `KERNEL_LEGACY_HANDOFF_CONFLICT`，未知/未冻结项 404 `KERNEL_LEGACY_HANDOFF_UNKNOWN`，无证据不恢复。既有 `legacy-settle`/`advance-legacy` 在全部接管项核对后解除等待并继续推进；重复推进与重启保持幂等，不自动重放或释放占用。

验证：新增 `lib/live/legacy-inflight-handoff.test.js` 9 项（先红后绿），覆盖预览四类在飞项与默认阻塞零写入、显式接管迁移/记录校验/回滚阻断/幂等重放、严格清单拒绝多余字段与空清单回滚、运行副本冻结与推进等待、marker 缺失保护、`reconcile-handoff` 四类恢复/幂等/冲突、既有结算解除等待、CLI 默认拒绝/显式接管/受控核对；`node --test lib/live/legacy-inflight-handoff.test.js lib/live/legacy-runtime.test.js` 23/23，全量 Host 测试与闸门在交付记录中复验。不改客户端、不升 `package.json` 版本、不改 `CHANGELOG.md`。
