# 约定负载与重放/故障/越权/多后端组合验证

对应规格：[UC-LOAD-REPLAY](specs/use-cases/test-load-replay.md)（AC-LOAD-REPLAY-01/02/03）。本页说明可重复运行的压测入口、
组合套件、结果字段与最近一次本机结果。

## 运行方式

```bash
# 约定负载压测：生成本机夹具、采样状态/详情读取与停止受理，默认写 /tmp/load-replay-load-<ts>.json
node scripts/load-replay.mjs --load --out /tmp/load-replay.json

# 组合套件：固定顺序 replay → fault → access → backend，并汇总负载指标
node scripts/load-replay.mjs --suite --out /tmp/load-replay-suite.json
```

参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--load` / `--suite` | 必选其一 | 单跑约定负载或组合套件 |
| `--out <json>` | 临时目录 | 结果文件路径；自动创建父目录并原子写入（临时文件 + rename） |
| `--samples N` | 30 | 状态读取、详情读取样本量（正整数） |
| `--warmup N` | 3 | 预热次数（非负整数，不计入样本） |
| `--threshold-ms N` | 1000 | p95 阈值（毫秒，正数） |
| `--exit-delay-ms N` | 20 | 夹具后端退出模拟延迟（毫秒，非负数） |
| `--exit-unconfirmed` | 关 | 模拟后端退出未确认，`exitMs` 记为 `null` |

退出码：`0` 全部通过；`1` 任何阈值/场景失败或执行异常（失败结果仍落盘）；`2` 参数错误。终端输出无颜色依赖，
与 JSON 同源，包含失败指标名、实测 p95、阈值、样本量与场景 id。

## 约定负载（夹具）

每次运行使用独立临时 `stateDir`（结束即删除），不调用真实外部模型、CLI、平台或网络，不读写 desktop profile。

| 项 | 数值 | 观测来源 |
| --- | --- | --- |
| 目标 | 100（10 活动、90 已收口） | `load.observed.goals` / `activeGoals` |
| 协同 | 10 个活动目标各 1 个 | `collaborations` |
| 每协同成员 | 4（≤4） | `maxMembersPerCollab` |
| 动态任务 | 12（每协同 1–2 个） | `dynamicTasks` |
| 主动消息 | 40（每协同 4 条） | `proactiveMessages` |
| 同时执行 | 2/2 槽占满（`executor.maxConcurrent=2`） | `concurrentRuns` / `poolLimit` / `poolFull` |

## 指标口径

- **nearest-rank p95**：复用 `lib/live/engine.js` 的 `percentileOf(sorted, 0.95)`，不复制算法。
- 每个指标对象含 `samplesMs`、`distribution`（`min/p50/p90/p95/p99/max/mean`）、`p95Ms`、`sampleCount`、
  `thresholdMs`、`verdict`（`pass`/`fail`）与 `failure`。
- 失败码：`load.threshold-exceeded`（p95 大于阈值）、`load.insufficient-samples`（空样本或低于 `limit`）、
  `load.non-finite-sample`（含非有限/负值）、`load.threshold-invalid`。`failure` 含 `metric`、`observedP95Ms`、
  `thresholdMs`、`sampleCount`、`scenarioId`、`message`。
- `stateRead`：`engine.readGoalsView()`。
- `detailRead`：`engine.goalView` + `engine.goals.workflowView` + `engine.coordination.collaborationView`。
- `stopAccepted`：依次对 10 个活动目标调用 `engine.goals.stop`，以公开调用完成且持久化 `stopped=true` 为受理时间点
  （固定 10 个样本）。

### 停止已受理 ≠ 后台已退出

`stop.stopAccepted` 只度量控制入口受理停止的耗时并参与 p95 阈值判定。`stop.exit` 单独披露实际退出：

```json
{ "exitMs": 91.084, "exitConfirmed": true, "backend": "fixture", "fixture": true, "status": "exited" }
```

`exitConfirmed=false` 时 `exitMs=null`、`status="unconfirmed"`，不当作已退出。当前环境不依赖真实外部模型/平台，
退出由夹具假后端延迟模拟并标注 `backend="fixture"`、`fixture=true`；**真实后端退出耗时未在本工单实测**。

## 组合套件

固定顺序执行，每场景独立临时 `stateDir`，失败被捕获并保留其余场景结果：

| 顺序 | 场景 | 步骤 | 验证行为 |
| --- | --- | --- | --- |
| 1 | `replay` | `decision-replay`、`message-replay` | 同键重放 `replayed=true` 且副作用只执行一次；同 `clientId` 消息只落一条 |
| 2 | `fault` | `crash-reservation`、`unknown-exit`、`lost-receipt` | 崩溃重启预留保留 `unknown` 且用量未知不记 0；未确认退出结算为 `unknown`；丢回执记 `failed` 可重试，重试后 `delivered` |
| 3 | `access` | `forged-identity`、`cross-goal`、`expired-request` | 伪造身份/跨目标被 409 拒绝并归档留痕且无副作用；引用旧计划版本的过期请求被拒绝归档、不落消息 |
| 4 | `backend` | `missing-capability`、`readonly-constraint`、`missing-usage` | 缺失预设判 `missing` 并阻塞派发；只读岗位承接写任务被拒；缺失 usage 为未知（非 0） |

汇总字段：`summary.total/passed/failed/error/verdict/failures/loadVerdict/stop`。每个场景记录 `status`
（`passed`/`failed`/`error`）、`steps` 与失败定位 `failure = { scenarioId, scenario, step, code, message }`；
`summary.stop` 分别报告 `stopAccepted` 与 `exit`。总体 `verdict` 在负载失败或任一场景非 `passed` 时为 `fail`，
CLI 退出码非零且结果文件仍写入。

## 最近一次本机结果

2026-12-20，本机 Node 24（macOS），默认参数（`samples=30`、`warmup=3`、`threshold=1000ms`、`exitDelayMs=20`）：

| 命令 | 结果 |
| --- | --- |
| `node scripts/load-replay.mjs --load --out /tmp/load-replay.json` | PASS，退出码 0 |
| `node scripts/load-replay.mjs --suite --out /tmp/load-replay-suite.json` | PASS，退出码 0 |

负载观测：目标 100／活动 10／协同 10／每协同成员 4／动态任务 12／主动消息 40／同时执行 2/2（池满）。

压测（`--load`）：`stateRead` p95 **1.638ms**（30 样本），`detailRead` p95 **0.165ms**（30 样本），
`stopAccepted` p95 **16.066ms**（10 样本），退出耗时 `exitMs=119.578ms`（夹具模拟，`exitConfirmed=true`）。三项 p95 均
≤ 1000ms 阈值。

套件（`--suite`）：`replay`/`fault`/`access`/`backend` 全部 `passed`（共 4 场景、11 步），汇总
`total=4 passed=4 failed=0 error=0 verdict=pass`；负载 `stateRead` p95 1.842ms、`detailRead` p95 0.161ms、
`stopAccepted` p95 16.911ms、夹具退出 `exitMs=138.345ms`。

## 边界与风险

- 计时受本机负载与文件系统噪声影响；阈值可配置，预热与样本量固定，**本机结果不默认作为 CI 硬门槛**。
- 夹具用假后端验证停止受理与退出分离的语义，不代表真实模型/平台退出耗时。
- 被测版本未确认（契约 revision 1）；结果中的 `target.confirmed=false` 如实标注。
- 本工具只写独立临时目录与指定 `--out`，不污染仓库；不启动后台 worker 或外部进程。
