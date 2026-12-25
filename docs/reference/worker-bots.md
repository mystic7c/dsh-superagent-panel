> 历史设计。当前执行以 [岗位实例与工作流](../instance-dispatch.md) 为准，旧管理接口和文件派单已移除。

> 本页说明现有 Bot 定义与派单兼容入口。新岗位、实例、专职协调和交接按 [产品设计](../product-design.md)；页面结构按 [UI 规格](../ui-redesign.md)。实际配置与迁移以当前源码和已核验证据为准。

# Worker + Bot：派单与后端

## 一句话

派单只筛一条硬事实——**后端此刻可用**；选谁由模型读 **Bot 自己写的那段说明**来答。Bot 只描述「我是谁、什么样的活派给我」，不描述能力、不申请权限。危险行为在系统层处理。

## 1. 三层

| 层 | 是什么 | 住在哪 | 谁改 |
| --- | --- | --- | --- |
| 后端 / 环境 | 这台机器上有没有可跑的执行环境 | `executor.workers.<backend>` + 探针证据 | 设置 → 模型与后端 |
| Bot | 身份 + 一句话说明 + 什么样的活派给它 | `<stateDir>/worker-bots.json`（0600） | Bot 页编辑器 |
| run | 一次执行的可追责记录 | 每单的 run 记录 | 引擎写 |

配置里只放人真正知道的事实：这个 Bot 叫什么、干什么、什么样的活派给它。其余（能不能跑、该给谁）由代码判定，判不了就如实降级。

## 2. 派单

三层收敛：**显式 → 挑选 → 默认**。

### 2.1 显式（按单/按仓库指定）

| 来源 | 字段 | 语义 |
| --- | --- | --- |
| 仓库指定 | `repos[].bot` | 这个仓库的活永远交给它，跳过挑选 |
| 工单指定 | `ticket.botOverride` | 只对这一单生效 |
| 正文点名 | 工单标题/正文写了 Bot 的 `name` 或 `id` | 人写进工单的那句"让 X 去做"也算显式意图 |

写它们的理由永远是「我知道的比模型多」。字段归一化沿用 `lib/live/repos.js:119-122`；正文匹配由 `namedBotOf` 做：两边去掉空白、转小写后做包含匹配，取最长命中（名字里带连字符/空格不影响），名字短于 4 字不参与、避免误伤正文。仓库配了 `bots` 范围时，正文也只能点名范围内的 Bot——**字段 > 正文 > 模型**，`because` 记「工单正文点名 X」。

### 2.2 候选（代码判定）

候选 = 所有 Bot 中，**后端此刻可用** 的那部分：

- `dsh`：预设能解析（进程内探针，免费，引擎启动时跑一次）
- CLI 后端：`<stateDir>/backend-verify.json` 有冒烟证据，且 CLI 版本未变（变了即失效，等自动复核）

没有别的过滤条件——预算很紧、只写报告的 Bot 都进候选。「它不该接这单」写在说明里。

`whenToUse` 的质量由写的人负责，系统不替它评：写得模糊导致选错，是配置问题，不是系统问题。编辑器只用一个占位示例
示范写法（边界 + 反例），不加说明段落（1.5.2 的编辑器规则）、不做规则检查、不进 `problems`。

### 2.3 挑选（一次模型调用）

- **输入**：每个候选的 `name` / `description` / `whenToUse`，加工单标题与正文（截断 4000 字）。
- **输出**：`{"botId": "...", "because": "一句话"}` 或 `{"botId": null}`。
- **校验**：`botId` 必须在候选集合内，否则按失败处理（不猜、不就近选）。
- **不调模型**：候选只有 1 个 → 直接就是它；缓存命中（`dispatch.cacheSeconds`，默认 600 秒）；已在显式层命中。
- **缓存 key**：`sha256(候选 id 序列 + 每个候选的 whenToUse 摘要 + 工单标题正文摘要)`。改了任何一段说明，旧答案立即失效。
- **用哪个模型**：现有决策模型（`eval.decision.endpoint` / `model` / `tokenFile` / `timeoutMs`），不新增模型配置。它负责「这单该不该做」，也负责「这单该谁做」。
- **限流**：沿用 `dispatch.maxPerPoll`；超出的单排到下一轮，先按默认 Bot 记账。

### 2.4 降级

| 情况 | 结果 | `run.dispatch.degraded` |
| --- | --- | --- |
| 模型不可用 / 超时 | 默认 Bot（`executor.bot`） | `pick-unavailable` |
| 调用失败 / 返回不可解析 | 默认 Bot | `pick-failed` |
| 返回候选外的 id | 默认 Bot | `pick-invalid` |
| 答「都不合适」 | 默认 Bot | `pick-none` |
| 候选为空 | 默认 Bot | `no-candidate` |
| 显式 / 单候选 / 缓存 | 相应 Bot | 不记 |

降级必须可见：run 详情与 Bot 统计都要能看出这一单没经过挑选。

### 2.5 run 里存什么

```jsonc
"dispatch": {
  "source": "explicit-repo" | "explicit-ticket" | "explicit-text" | "pick" | "default",
  "candidates": ["generalist", "reviewer", "dsh-plugin-dev"],
  "picked": "generalist",
  "because": "这单改 web-app 前端；reviewer 的说明写明只评审",
  "cacheHit": false,
  "degraded": null
}
```

存下「当时有哪些候选」是关键：说明改了以后，旧单为什么是那个答案仍然对得上。

## 3. Bot 契约（`worker-bots.json` v3）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 小写 kebab，稳定不变 |
| `name` | string | 显示名 |
| `description` | string ≤120 | 一句话说明，给**人**扫列表用 |
| `whenToUse` | string ≤300 | 什么样的活派给我、什么样的别派。挑选时读的就是它 |
| `prompt.role` | string | 角色提示词，执行时注入 |
| `backend` | `dsh` \| `claude` \| `codex` | 默认后端 |
| `deliverable` | `change` \| `report` | 可选。声明这个 Bot 的 run 交付什么：`change` 改代码；`report` 出文档（分析报告与 UAT 测试报告是同一类交付）。工单手动选择（`routeSelection.deliverable`）与 per-run 覆盖优先于它，留空按正文判断 |
| `model` | `{provider, model}` | 可选覆盖，缺省跟随执行器 |
| `preset` | string | 可选，DSH 预设 |
| `skills` | object | 可选偏好 |
| `budget` | `{timeoutMs, idleTimeoutMs, maxRepairRounds}` | 可选。范围 60s–2h / 60s–1h / 0–6，缺省继承执行器。该旧 Bot 层配置时间与次数；目标 token 预算及未知用量见快速开始 |

- 文件版本 `BOT_FILE_VERSION = 3`。
- 内置只有两个：`generalist`（通用实现）与 `reviewer`（只评审）。`BOT_BUILTIN_IDS = ['generalist', 'reviewer']`。
- 内核只从 `<stateDir>/worker-bots.json` 读，worktree 里的同名文件忽略。
- `budget` 不在编辑器里给输入框，只在详情里只读显示继承来的值。

## 4. 探针

`backendAvailability()` 返回四态之一 + 一句原因：

| 状态 | 含义 | 派单 |
| --- | --- | --- |
| `available` | 探针通过 | 进候选 |
| `unverified` | 没有证据 | 不进候选 |
| `checking` | 版本变了，复核中 | 不进候选 |
| `missing` | CLI 不在 | 不进候选 |

核验时机：保存后端配置后自动跑一次、引擎启动时跑一次；人工只在失败时介入。原因要写清是哪一条——CLI 不在 / 版本变了 / 没有冒烟证据。

## 5. 系统层约束

工具可用性与实际隔离范围按已核验后端和当前许可说明，Bot 自述不授予权限。现有交付物检查包括以下约束。

- **交付物契约**（`lib/live/routing.js` 的 `checkDeliverable`）：类型只约束"交付什么、能不能碰工作树"，不限制 worker 的工具——后端解绑，`report` 也能用 Bash 和浏览器。
- **判定在事后**：`report` 改了工作树、正文为空 → 直接停车（不提交、不推送），不再"悄悄改判成 change 交付"。
- **工具不参与判定**（1.5.34）：worker 中途用了哪些工具既不进判定也不进 stopping reason。交付物只对产物本身负责；"这单该不该交给会动手的 Bot"由派单解决，不由交付判定兜。
- 历史包袱：route 里的 `bot: 'read-only'` / `execProfile` 现在只是台账标签（表示工作树只读），不再决定任何工具权限。
- 工具、文件及外部动作的约束按实际执行后端和许可核验；产物检查与运行隔离分别报告。
- UI 口径：不承诺隔离，工具面是契约不是沙箱。

## 6. UI

| 页签 | 内容 |
| --- | --- |
| Bot | 左列表（内置 / 自建 / 待沉淀）；右详情五项 + 预算只读：名称、后端、一句话说明、什么时候派给它、角色提示词；「谁会把活派给它」只读区（默认 Bot / 仓库指定 / 工单手动指定）；最近表现（通过率、平均返工、闸门通过率、中位耗时、最近一次）；待沉淀列表（`adhoc:<hash>` 出现 ≥3 次，点击预填编辑器，不自动写入） |
| 工单详情 | 三层逐条命中理由：1 EXPLICIT / 2 PICK / 3 DEFAULT；「这一单如果没有仓库指定」展示候选、模型读到什么、答案与理由；「为什么不是它们」；后端不可用时理由写清原因 |
| 设置 → 派单 | 候选怎么来、怎么选、什么时候不调模型、失败怎么办、危险行为在哪拦；两种显式指定 |
| 设置 → 模型与后端 | 三张后端卡（`派单 可用` / `复核期间跳过` + 原因 + CLI 路径 + 核验时间）；默认后端与降级后端（降级只在派单时生效，运行中不重试） |

## 7. 旧文件迁移核对

1. 首次启动读 v2 文件：未知键丢弃并在启动日志列一次 `droppedKeys`；写回时升 v3。
2. 写回前备份 `worker-bots.json.bak`。旧版本读 v3 会丢弃 `whenToUse`，回滚必须用备份恢复——这是唯一不可自动补救的降级。
3. `live.json` 里失效的派单键读时忽略、写回一次净值，日志各提示一行。
4. 指向已移除内置 id（`surgical`）的 `repos[].bot` 与 `ticket.botOverride` 加载时丢弃并记 warning，这一单落到默认 Bot，不报错。


当前字段和归一化核对 [现行实例执行参数](../../lib/live/instance-options.js)、[bot-catalog.js](../../lib/live/bot-catalog.js)、[dispatch.js](../../lib/live/dispatch.js)。运行预算、停止和恢复按 [快速开始](../quickstart.md) 核对。
