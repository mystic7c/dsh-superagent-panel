# Handoff — T01–T04（基线 `7f3263f` / 1.5.308）

> 写给下一个接手的人/Agent。读完这一份就能继续，不用翻对话。日期 2026-12-08。

## 一句话状态

`feature/goal-cockpit-contract` 本地有 8 个提交（均未推送、未开 PR）；T01–T03 已按三轮复验逐项返工完，**最后一轮验收尚未复核**；T04 只有 N01 纯函数（含本轮修的 4 个缺陷），接入项未做。

```text
7f3263f fix(1.5.308)  复验第三轮：重启接管、代次原子提交、放行候选核对、CLI 附件边界与 T04 纯函数
707fddd fix(1.5.307)  候选稳定、证据边界与所有权代次（复验 R01–R12）
31f999f feat(1.5.306) 版本化工作流模板与 next-action 纯函数（N01）
aaf3d8c feat(1.5.304) T03 剩余：diff 读冻结候选 + 返工复用工作树（AC-014/039）
a827518 feat(1.5.303) T03：执行器冻结候选、回到候选版本入口
72b2dc3 feat(1.5.302) T03：N04 候选冻结与验证现场
85e991b feat(1.5.301) T02 面板 + AC-005 规格漂移失效
7ceeefc feat(1.5.300) T02 主机侧：目标与人工验收接入（validation-only）
fd9415f feat(1.5.299) T01：工作流台账与逐项验证底座
```

分支从 `develop` 开出；`origin` 停在 `f0bbb7b`（旧版）。**不要推 `main`/`develop`，不要强推**。

## 已经完成什么

| 切片 | 内容 | 关键文件 |
| --- | --- | --- |
| T01 | N02 台账（`workflow/<goalId>/state.json` + `records/`，幂等写入、损坏备份+阻塞、所有权锁），N03 逐项验证（契约摘要、四类结果、求值/失效） | `lib/live/workflow-store.js`、`lib/live/verification.js` |
| T02 | `repo.workflow`（默认关闭）、`goal.workflowRef`、M01 唯一写源（workflow 目标旧 tick 不写 acResults）、候选确认/逐 AC 人工确认/验证导入/例外（hard rule 拒绝）、`legacy` 历史口径、驾驶舱只读台账+确认/例外入口 | `lib/live/goals.js`、`lib/live/engine.js`、`lib/live/repos.js`、`lib/live/live-json.js`、`index.js`、`client/src/cockpit.js`、`scripts/render-check.mjs` |
| T03 | N04 候选（整树冻结含新文件、`cand_` 摘要、漂移检测、恢复、独立验证现场 `createValidationScene`）；执行器在每轮闸门前后冻结/检查、失败即停、后处理前移、交付树=已验证候选、放行复核候选、diff 读候选提交；`restoreCandidate` 路由与按钮；M05 附件持久化（DSH/CLI 同一 schema，CLI 走工作树外 `worker-results/<runId>`） | `lib/live/candidate.js`、`lib/live/executor.js`、`lib/live/attachments.js`、`lib/live/worker-cli.js`、`index.js`、`client/src/ticket-detail.js`、`client/src/live-model.js` |
| T04 前置 | N01 模板（validation-only@1 / change@1）、模板摘要、稳定动作键、`nextActionOf` 纯函数 | `lib/live/workflow.js` |

## 最后一轮修了什么（1.5.308，验收方 4 P1 + 2 残留 + T04 纯函数 4 缺陷）

1. **重启接管**：`GoalStore.workflowFor(goal)` 首次写入前 `claim` 已有台账；所有写入口改走它。
2. **代次原子提交**：`WorkflowStore.writeFenced()`（锁内读 owner→核实例+代次→写）；`recover()` 锁内交接新一代；陈旧 `owner.lock`（>10s）回收。
3. **放行不交付未验证内容**：`assertReleasedCandidate`（release 分支交付前核对树=受许可候选，不一致 `candidate_failed`，不提交不推送）；publish 闸门轮后 `assertDeliveryAllowed` 用冻结候选。
4. **CLI 附件边界**：`persistRunAttachments({roots})` 接受 `run.resultDir`。
5. **残留**：`evidenceBytes` 与磁盘大小比对；锁回收。
6. **T04 纯函数**：模板 `dependsOn` 逐节点复制；`waiting-human/waiting-external` 返回 `wait`；人工节点重开返回 `waiting-human`；依赖成环 `stop` 带环路径。

## 验证证据（本轮实测）

```bash
node --test --test-timeout=40000 lib/live/*.test.js   # 1060/1060
npm run verify                                        # 13/13, 171.1s
```

演示实例（独立端口/状态目录，仍在跑）：`http://127.0.0.1:50098/?token=…`（token 见对话；状态 `/tmp/sa-wf-demo3`；演示仓库 `/tmp/dsh-wf-demo-repo`，目标 G-000001，target def5678 r2，含一条例外）。

## 下一步（优先级从上到下）

1. **等验收**：把 `7f3263f` 交给验收方复核；若再出反例，先按「安全拒绝/正确失效」加 owning test 再改实现。
2. **T04 接入**（设计 §10 T04：N01 已就绪）：
   - 节点实例状态台账（`state.json` 的 nodes）+ 意图与预算预留、动作键原子落工单；
   - 节点级 per-run 参数、选人模型与失效策略；
   - 结构化产物求值、失败分类路由、重启与未知动作对账。
   入口：`lib/live/workflow.js` 纯函数只算下一步；写路径归 `engine.js`（goalTick）与 `executor.js`。
3. **N04 补齐**：M04 的 hold/许可检查在 T03 已落（`deliveryHold`），但“独立验证运行”仍只有 `createValidationScene` 建现场，未接真实验证执行。
4. **客户端**：T04 页面投影（节点状态/阻塞原因/许可入口）尚未做，目前只有 T02 的 AC 台账。
5. **收尾**：全部完成后跑 gates → 开 PR（base `develop`）→ 人评审合并；**别直推**。

## 硬约束与坑

- 本地提交不推送（用户要求）；分支交付走 PR。
- 实测必须独立端口 + `DSH_SUPERAGENT_STATE_DIR=/tmp/...`，禁 desktop profile，测完 `pkill -f "scripts/dev.mjs"`。
- 改客户端必须同提交 `client/index.js`（`node scripts/build-client.mjs`）；Host 改要重载插件。
- 改行为必须补断言（`lib/live/*.test.js` 或 `render-check.mjs`）+ CHANGELOG + patch 版本。
- `workflow-store` 所有权是「实例+代次」：任何绕过 `writeFenced/atomic` 的直接 `write()` 都会破坏围栏。
- `goals.js` 的旧 tick 对 workflow 目标只 `refreshWorkflow`，不要再往里加 AC/终点写逻辑（M01 唯一写源）。
- 验收材料在 `verification/`（gitignore，不进仓库）：三轮报告与复现脚本，修复后对应断言应失败。

## 文档索引

- `docs/development-workflow-requirements.md`（v1.1，43 条 AC）
- `docs/development-workflow-design.md`（v2.0，M01–M12/N01–N04/T01–T08/§9 验收/§10 任务表）
- `docs/pages.md`、`docs/quickstart.md`、`CHANGELOG.md`（1.5.299–1.5.308 逐节有根因/修改点/验证数字）
