# 开发工作流交接快照（2026-12-09）

> 历史快照。下文的分支、PR 状态、工作路径和命令均对应当时现场。现行流程见[自开发](../self-development.md)和[交付与发布](../delivery.md)。

> 更新：2026-12-09。分支 `feature/tkt_205e437cc80948c4`；本次重写随 1.5.339 提交，代码能力对应 1.5.337；当前 head 以 `git log -1` 为准。
> [PR #165](https://github.com/mystic7c/dsh-superagent-panel/pull/165) → `develop`：OPEN / MERGEABLE / CLEAN，最新 head 的 `test (22)`、`test (24)`、`open-pr` 共 5 项检查全绿。
>
> **一句话状态**：F01–F10、R01–R06 与设计 M02/M05/M07/M08/N03 的机制已落地，Host 1158/1158、gates 14/14；但**没有新的独立复验，不能签收 T01–T08**。真实调查/部署 UAT、当前 HEAD 真实最短闭环仍未跑。
>
> 工作区可能还有另一路未提交的文档改动（README、设计/需求、system-requirements、product-design、docs/plans）。接手先 `git status`，保留并区分这些改动；不要 reset/clean，也不要把它们当成已提交事实。

## 0. 先确认状态

```bash
git status --short --branch
git log -8 --oneline
gh pr view 165 --repo mystic7c/dsh-superagent-panel \
  --json state,headRefOid,baseRefName,mergeable,mergeStateStatus,statusCheckRollup
```

- 主工作目录：`/Users/mlamp/Documents/workspace/private/dsh-plugins/dsh-superagent-panel`。
- 唯一活动 feature：`feature/tkt_205e437cc80948c4`；不要按旧分支 `feature/goal-cockpit-contract` 或已清理的 T06 分支继续。
- 旧状态目录 `/tmp/t06-state2`、`verification/` 下的历史材料只作证据；旧台账里的 completed 不是本轮验收签字。

## 1. 现在能跑到哪（机制层）

| 能力 | 现状 |
| --- | --- |
| 目标/契约/台账 | `GoalStore` + `WorkflowStore`：目标、契约修订、逐 AC 记录、所有权代次、预算预留、人工决定、例外、findings、等待区间 |
| 模板 | `validation-only@1`、`change@2/@3`、`investigate-change@1`、`converge@1/@2`；新目标默认最高版本，旧台账按版本固定 |
| 需求/设计接力 | `change@3`：需求草案 → 人工确认 → `design-solution`（结构化设计） → 实施 → 闸门 → 独立复核 → 逐 AC 验证 → 交付 → PR |
| 调查 | `investigate-change@1`：草案 → 调查（`problems/options/evidenceRefs`） → 人工确认 → 复用修改路径 |
| 收敛 | `converge@2`：测试 → 归并发现 → 修复 → 交付 → 等准确部署 → 定向复验 → `full-verify` 全范围验证 → 同版本终检 |
| 候选/复核 | 冻结候选、独立 validationScene、复核 verdict（FAIL/矛盾/缺证据都阻止交付）、PR 当前身份/base/源分支/head/必需 CI |
| 程序证据 | `repo.gates[].acIds` + 结构化 `acResults` → verification 记录；`workflow.fullVerify` 在部署后产出同 target/environment 的逐 AC 证据 |
| 权威交接 | 报告节点完整正文写入 `workflow/<goalId>/artifacts/`；任务包给出路径、sha256、字节数与摘要；规格确认冻结 `specRef`，漂移时给 `specDiff` |
| 角色 schema | `review-code` verdict；`investigate` 的 problems/options/evidenceRefs；`design-solution` 的 acIds/risks/steps/verification |
| 预算/恢复 | tickets/agentRuns/iterations/tokens 上限；嵌套修复与同工单新 Run 独立领取额度；停止、找回工单、动作键幂等、等待 carry 累计 |
| 运营指标 | 工作流决定/等待/参与者持久累计；冷启动预加载台账；usage 覆盖率不把未知当 0 |
| 人工闸门 | 契约确认、人工 AC、finding 处理结论、retry/assign、发布授权；发布需 `executor.allowPush`，插件不执行生产部署 |

仍**没有**的能力：独立文档 change 节点（文档入库后作为真实输入）、`gates[].acIds` / `workflow.fullVerify` 的专用配置界面、跨后端 worker 读取权威工件的实测、真实 UAT 签收。

## 2. 验收状态（不要把机制通过当签收）

- 上一份**独立验收**针对 1.5.326/1.5.327，结论不通过；**复验**针对 `e936278` / 1.5.328，结论仍不通过（4 P1 + 2 P2）。
- 1.5.331 修复了复验的 R01–R06；复验材料 18 个脚本现由本项目自跑 18/18 通过，但这**不是独立复验**。
- 1.5.333–1.5.337 增加了程序证据、converge@2、权威工件、规格冻结/差异、change@3 设计节点与角色 schema，同样**尚未被独立复验覆盖**。
- 原 43 条 AC 矩阵不能直接改判；下面只列仍需收口的项：

| AC | 已补机制 | 仍缺 |
| --- | --- | --- |
| 005 | 规格 `specRef`（commit/path/原文工件）与 `specDiff` 行级差异 | 真实评审走查/复验 |
| 011/020/021/033/038 | 1.5.331 修复轮次、重跑预算、矛盾复核、指标累计 | 独立复验 |
| 012 | `change@3` 设计节点与角色 schema | 独立文档 change、真实五类产物 UAT |
| 023 | 调查 schema 与人工确认门 | 真实互斥业务选项/依据调查 UAT |
| 024 | 部署环境身份、定向复验、full-verify 全范围证据 | 真实同版本部署 UAT |
| 029 | 工作流人工节点进入「需要你」、历史走查材料 | 授权验收留证（可由 Agent 执行） |
| 032 | 历史 T06/PR #166 闭环材料有效 | 当前 HEAD 真实 worker→PR 闭环 |
| 037 | 权威工件路径/摘要、角色 schema | 跨后端读取工件实测 |
| 039 | report 禁写边界、设计 report 节点 | 独立文档 change 与真实版本引用接力 |
| 041 | 节点/Bot/来源/预算/终点的投影 | 完整输入输出追溯与人工可解释性签收 |

真实 UAT 清单：AC-005/012/023/024 的真实场景、AC-029 授权验收留证（可由 Agent 执行）、AC-032 当前 HEAD 最短闭环、AC-037 跨后端附件、AC-039 文档 change。单测、模拟依赖、jsdom、CI 绿灯都不替代这些。

## 3. 代码地图

```text
index.js                        Host 半：/superagent/api 路由与动作分发（改后需禁用→启用或重启）
lib/live/engine.js              Engine：目标 tick、动作、metrics、投影
lib/live/goals.js               GoalStore：目标、合同确认、AC/例外/finding、指标累计
lib/live/workflow.js            版本化模板与纯函数 nextActionOf
lib/live/workflow-run.js        控制器：节点派单、预算、失败路由、final-check/full-verify
lib/live/workflow-store.js      每目标台账：原子写、所有权栅栏、记录、预算、等待
lib/live/verification.js        逐 AC 记录校验、求值、例外、失效
lib/live/gate-evidence.js       闸门 acResults → 程序验证记录 + 持久工件
lib/live/candidate.js           冻结候选、漂移、独立验证现场
lib/live/executor.js            worker/闸门/修复/提交/推送/MR/部署观察
lib/live/dispatch.js            普通派单与工作流节点选人
lib/live/repos.js               repo.workflow/gates 归一化（含 acIds/fullVerify）
lib/live/live-json.js           配置保存校验
client/src/*.js                 面板源码；构建后提交 client/index.js 与 map
```

关键调用链：

```text
Engine.goalTick → GoalStore.tick → refreshWorkflow
  → advanceWorkflow → nextActionOf → 意图/预算预留 → 按 workflow.key 找回或建单
  → executeTicket → gates / 候选冻结 / 独立复核 / 交付
  → validate-acs → deliver → await-deploy → re-verify → full-verify → final-check
```

`goals.js` 的同名私有 `nextActionOf` 只用于旧目标展示，不是节点决策函数。工作流目标只由台账推进，旧 tick 不写 AC/终点。

## 4. 验证与实测

每次改动的最低要求（与 CI 相同）：

```bash
npm ci
node --check index.js
node scripts/build-client.mjs --check     # 改 client/src 先 node scripts/build-client.mjs
node scripts/check-keys.mjs
npm run types && npm run check:js
node --test lib/live/*.test.js
node scripts/render-check.mjs
npm run gates                             # 14 项，最终以它为准
```

真实实例必须独立：

```bash
DSH_HOME=/tmp/dsh-plugin-test dsh --profile web --no-open --port 0
# 用打印出的带 token URL；测完 pkill，删除临时 DSH_HOME
```

禁止安装/改动/重启 desktop profile，禁止把仓库目录 add 进 desktop。`verification/` 是 gitignore 的本地材料，换机器可能不存在；材料缺失时重建隔离反例，不把“找不到旧报告”当成通过。

## 5. 工作约束

- 从 `develop` 开交付分支；`main` 只接收 `release/**` / `hotfix/**`。不直接推 `main`/`develop`，不强推受保护分支，不 squash；PR 合并用 merge commit。
- 当前交付分支可继续推送；PR #165 合并前 `ci.yml` 必须绿，Actions 开的 PR 不能由同一个 token 合并，须人评审。
- 每个改动：在 `changelog.d/` 新增碎片（格式见其 README），不升版本、不改 CHANGELOG；提交信息
  `fix(<工单号或模块>): …` / `feat(...)`，不带版本号。发布只在 `release/x.y.z` 上跑 `node scripts/release.mjs`。
- 改行为补断言（`lib/live/*.test.js` 或 `render-check.mjs`）；改 `client/src` 必须同步构建产物；改 `tsconfig.check.json` 清单文件要过 `check:js`。
- 不删 `spec/`、`verification/` 或现有 `.gitignore` 规则；不改 `.git/config`、`.env*`、`secrets/`、`node_modules/`、`logs/`；不执行生产部署、EBS DDL/DML。
- 工作流写入遵守 `WorkflowStore` 的 fenced/atomic 原语；新目标节点/结果是权威来源，避免旧 tick 与新控制器互相覆写。

## 6. 历史与材料

- 三个 T06 P1（候选 outputs、旧结论重标、Goal 终态不一致）在 1.5.314 修复；1.5.315 用真实 worker 跑通最短闭环（PR #166，已关闭，仅作证据）。
- 独立验收：`verification/development-workflow-acceptance-2026-12-09.md`；复验：`verification/development-workflow-reacceptance-1.5.328-2026-12-09.md`。
- 验收矩阵：`verification/t01-t06-acceptance-matrix-2026-12-09.md`；真实闭环材料：`verification/t06-p1-closure-2026-12-09.md`；独立复核：`verification/t06-independent-review-2026-12-09.md`。
- 归档现场：`archive/feature-consolidation-2026-12-09/tkt_03e69d234f734f32`、`…/tkt_4a220ef600004739`（目录在 `/private/tmp/t06-state2/worktrees/`）；原 16 个 feature tip 在 `refs/backup/feature-consolidation-2026-12-09/`。不要把归档现场当主开发目录。
- 需求/设计保留原评审基线描述；当前实现以源码与本交接表核对，完成需逐项证据。

## 7. 阅读索引

- [README](../../README.md)、[AGENTS](../../AGENTS.md)、[需求](../workflow/development-workflow-requirements.md)、[设计](../workflow/development-workflow-design.md)。
- [页面说明](../pages.md)、[快速开始/配置](../quickstart.md)、[交付规则](../delivery.md)、[CHANGELOG](../../CHANGELOG.md)。
- [受控缺陷规格](../specs/use-cases/t06-controlled-defect.md)。
