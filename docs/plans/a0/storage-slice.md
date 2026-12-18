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
- `maxRuns` / `maxTokens`：非负安全整数或 `null`（不限制）；分别约束全部受控运行次数与模型任务用量余额。
- `backend.codexVersion`：可选固定 Codex CLI 版本；模型任务探测到的版本不一致时在调用模型前失败。

首次安装 `configure` 后，同内容重提幂等，不同内容拒绝（409）且不改在用配置；有遗留预留时拒绝安装。默认（无配置行）仍允许全部固定任务且不限额，保持旧控制目录可用。

- **预算**：claim 与回执同事务先检查允许任务与预算、插入 `reserved` 运行行，再启动子进程；未获准入时不写回执、不产生运行记录。完成回执同事务结算为 `consumed` 或 `unknown` 并登记产物。`maxRuns` 计全部预留/已耗/未知运行；`maxTokens` 仅约束模型运行，有限余额遇到模型预留、未知退出或已耗但未上报用量时冻结（`availableTokens: 0`）并阻止新模型运行；单次调用仍可能超余额。新控制者打开目录时把旧 ownerEpoch 遗留的 `reserved` 行转为 `unknown` 并保持占用。
- **产物**：每次完成运行把规范化结果（任务、状态、答案/版本/用量/错误与时间）原子写入 `artifacts/<sha256>.json`（目录 0700、文件 0600），并在完成回执登记 `{ref, sha256, bytes, mediaType}`。`artifact <runId>` 重新读取并核对路径、权限、字节数、摘要与规范 JSON；缺失或篡改拒绝。产物写入失败时记录 `artifactError`，运行预算仍正常结算。模型答案仍仅限固定算术题，不代表真实业务产物。
- **未完成**：未实现旧 Engine JSON 的单写者迁移、兼容入口与回滚；未实现长期服务、跨进程停止或服务重启演练；未做真实业务后端配置与真实业务产物。完整 AC-ORCH-039/040/043/044、A0-A 和 A0.1 仍不能据此关闭。

验证：本轮新增配置限定/幂等/冲突、maxRuns 与 token 预算、未上报用量冻结、版本不匹配前置拒绝、运行产物读取与篡改反例、接管遗留预留转 unknown、schema v2→v3 升级及 artifacts 目录权限测试。全量 Host 2223/2223、发布工具 12/12，完整 gates 通过；Node 24.22.2。真实 Codex 模型中断与恢复记录沿用上节，不宣称本轮重新调用真实模型。
