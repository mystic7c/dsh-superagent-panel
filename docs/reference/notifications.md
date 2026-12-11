> **状态**：P0 + 每日摘要已实现（1.5.22）；运维群、`@` 提醒、面板投递列表未做。实现见 `lib/live/notify.js`、`lib/live/outbox.js`、`lib/live/engine.js`。
> 2026-12-01 决策：不做运维群（通知只回来来源群）、不做 `@` 提醒、模板固定中文、每日摘要要做并带设置开关。
> 关联：[pages.md](../pages.md)（概览待办箱）、[intake-and-eval.md](intake-and-eval.md)（评估确认 `接单/忽略`）、
> `lib/live/reviews.js`（现有群内确认闭环）。

# 群内通知与反馈

## 一句话

工单跨过每个**人需要知道的里程碑**时，主动往它来源的群里发一条短消息；人可以直接在群里回一条命令
（回答 / 重试 / 停止 / 验收 / 拒绝 / 知道了），命令复用面板按钮的同一条路径，并把结果回执到群里。
通知的投递台账独立于 `inbox.json`：面板待办是「打开面板时看什么」，通知是「不看面板时也别错过」。

## 1. 现状与缺口

已有的三块：

| 机制 | 位置 | 今天做什么 | 缺口 |
| --- | --- | --- | --- |
| 群消息轮询 → 信号 → 决策 → 工单 | `lib/live/engine.js:2435` `pollSync` | 从群消息识别需求并建单 | 建单/失败/等人**不发消息** |
| 评估确认 | `lib/live/reviews.js`、`engine.js:2257/2302` | 通知内容里的一个开关：开 = 每条候选都发「接单 A12 / 忽略 A12」，关 = 不评估不发 | 只管「要不要开单」，不管开单之后的进度 |
| 面板待办 inbox | `lib/live/inbox.js`、`engine.js:442` | 派生闸门/验收/合并/发布/失败等「需要你」项 | 只存在于面板；不投递、没有回执 |
| 执行器回帖 | `lib/live/executor.js:1872`、`:2397` | `allowReply=true` 时把报告或 MR 结果发回来源群 | 两条一次性 `sendText`，无台账、无去重、无命令、重启可能重发 |

所以：**事件源和投递通道都在，缺的是一层「通知台账 + 派发器 + 命令解析」**。不新建 IM 客户端，
不改 `octo.js` 的发送契约（`type:1` 纯文本，`sendText` 已明确不重试：服务端没有幂等键）。

## 2. 机制总览

```
群消息 ──轮询──> 信号/决策 ──> 工单状态机 ─┬─> inbox.json    （面板待办，已有）
                                          └─> notify 派生 ──> notify.json（outbox）──> sendText ──> 来源群
                                                                   ▲                         │
群回复命令 ──同一次轮询──> 命令解析（先于 intake）──> 复用面板动作 ──┴── 回执（Superagent: …）
```

三个新文件/模块，职责与现有代码一一对应：

| 模块 | 职责 | 参照 |
| --- | --- | --- |
| `lib/live/notify.js`（纯函数） | 工单短码、事件派生、每日摘要、消息模板、命令解析 | `reviews.js` |
| `lib/live/outbox.js`（存储） | `notify.json` 的原子/串行读写、去重、认领、保留 | `inbox.js` |
| `lib/live/engine.js` 新增方法 | `deriveNotifyEvents()` / `pumpNotifications()` / `handleNotifyCommand()` / `notifyView()` / `resendNotification()` | 现有 `refreshInbox`、`sendReviewPrompts` |

**为什么不做成「每个状态变化处发一条」**：`executor.js` 里改写 `ticket.status` 的点有二十多个
（`:1088`、`:1124`、`:1488`、`:1678`、`:2588`、`:2924`…），逐点插 `sendText` 会得到二十份重复模板、
每处都要处理失败，而且重启后没有「这条发过没有」的记忆。派生式只读最终状态，幂等键由状态本身决定。

**为什么不用 inbox.json 当投递台账**：inbox 的语义是「条件消失就自动消失」（`applyDesiredInbox` 会把
不再派生的项标 `resolvedAction='auto'`），进度类消息（已开 MR、已部署）不是待办，也不该在条件消失时消失。
两个文件共用同一套写入模式，但生命周期不同。

## 3. 通知事件

事件 = `{ key, type, ticketId?, at, channelId, channelType, lines[], actions[], expiresAt }`。
`key` 是幂等键，写死在派生函数里；同一 key 一辈子最多发一次（除非人工重发）。

| type | 触发条件（派生） | 默认 | 发给 | key |
| --- | --- | --- | --- | --- |
| `intake` | 决策 `accept` 且带 `ticketId`（自动或人工接单） | 开 | 来源群 | `intake:<decisionId>` |
| `failure` | 工单 `failed/ci-failed/deploy-failed`，或 run `worker_lost` | 开 | 来源群 | `failure:<ticketId>:<runId>` |
| `gate` | `gate-blocked`（闸门失败等人放行） | 开 | 来源群 | `gate:<ticketId>:<runId>` |
| `question` | `awaiting-answer`（worker 提问） | 开 | 来源群 | `question:<ticketId>:<runId>` |
| `accept` | `deployed`（或手动验收仓库的 `merged`）且 `links.acceptance.ok !== true` | 开 | 来源群 | `accept:<ticketId>:<deployAt/headSha>` |
| `merge` | `merge-blocked` | 开 | 来源群 | `merge:<ticketId>:<headSha>` |
| `publish` | `ready` + 干跑完成 / `gates-passed` 未推送 | 开 | 来源群 | `publish:<ticketId>:<runId>` |
| `delivered` | 首次出现 MR：`mr-open/ci-pending/pushed` | 开 | 来源群 | `delivered:<ticketId>:<iid>:<headSha>` |
| `merged` | 首次 `merged` | 开 | 来源群 | `merged:<ticketId>:<mergeCommit>` |
| `closed` | run 交付报告后 `closed`（人工 dismiss 不发） | 开 | 来源群 | `closed:<ticketId>:<runId>` |
| `started` | 进入 `working` | 关（噪音） | 来源群 | `started:<ticketId>:<runId>` |

说明：

- `gate/accept/merge/publish/failure` 的条件与 `deriveInboxItems`（`engine.js:442`）是同一组判定，
  实现时直接复用该函数的输出（`inbox` 数组），只在通知层加 key 前缀，避免两份判定漂移。
  inbox 的 key 已经带了 `runId`/`headSha`，天然满足「同一问题只发一次、修好后再次坏掉是新事件」。
- 每条进度只报**最新状态**：一轮轮询内从 `working` 直接跳到 `deployed`，只发「已部署」，不会补发中间态。
- `intake` 用 `decision.at >= baseline` 过滤，避免开启通知时把历史决策全部补发（见 §4 基线）。
- **没有运维群**：来源/引擎异常不设群通知，继续只出现在面板待办（`source`/`engine` 项）。将来要运维群时
  再加 `system` 类型与目标渠道，不动已发台账。
- **不发**：每条被忽略的普通消息（会刷屏，且 `requireMention` 今天解析但未实现，无法区分「在跟机器人说话」）；
  人工在面板 dismiss 的工单；dry-run 的任何事件。

### 消息格式

统一 `Superagent:` 开头（现有自回复过滤 `engine.js:589` 依赖这个前缀），纯文本、≤1500 字、不含
token/绝对路径/大段 diff；错误只取首行并截 200 字。模板固定中文，不做多语言/按群改文案。

```
Superagent: 已接单
工单：T-K7M2X · 修复收款校验
仓库：web-app · 来源：EBS 群
接下来：自动执行中，出结果在这里同步；发「知道了 T-K7M2X」可静音本单
```

```
Superagent: 需要你处理（闸门未通过）
工单：T-K7M2X · 修复收款校验
原因：frontend · lint 3 个错误
处理：发「重试 T-K7M2X」重新执行，或到面板看完整输出
```

```
Superagent: 等你验收
工单：T-K7M2X · 修复收款校验
MR：https://gitlab.example.com/…/merge_requests/42（已合入 dev）
UAT：https://uat.example.com/…（部署成功）
发「验收 T-K7M2X」或「拒绝 T-K7M2X 原因」；「知道了 T-K7M2X」只静音不验收
```

每条「需要人」的消息都带该类型的动作行；无动作的纯进度消息不带命令，避免把人引到无效操作上。

### 3.1 每日摘要

- **开关**：`notify.digest.enabled`（默认关）+ `notify.digest.time`（默认 `09:00`，本地时区）。
- **发给谁**：按**来源群分组**，每个群只收到自己群工单的摘要；没有待办和动态的群不发（不刷空消息）。
  现在只有一个监听群，等价于一条总结；以后多群也不用额外配置。
- **何时**：引擎在每次轮询末尾检查本地时间，跨过 `time` 且当天该群未发过即入队一次；进程当时没起，
  当天首次轮询补发（不跨天补）。
- **内容**（固定中文，≤1500 字）：

```
Superagent: 昨日概况 2026-12-01
新接单 4 · 已合并 2 · 失败 1 · 关闭 1 · 等你 2
失败：修复收款校验（T-K7M2X）
等你：导出对齐（T-Q3P8A）
详情到面板查看。
```

- **也走 outbox**：key `digest:<channelId>:<yyyy-mm-dd>`，同样最多一次、可在面板重发；摘要不参与
  `perTicketSeconds`。静默期内按普通优先级挂起（10 分钟后重试），静默结束补发，不丢。
- 统计窗口是最近 24 小时（不是自然日）；`close` 按 `status=closed` 的 `updatedAt` 计；等待数取当下的
  `gate-blocked / awaiting-answer / merge-blocked`。
- 摘要正文不列全部工单，只列计数 + 最多各 2 条失败/等待；完整列表仍在面板。

## 4. 投递语义：宁可漏发，不重复发

`octo-cli message send` 没有服务端幂等键（`octo.js:120` 注释、`spec/research/lobehub-product-lessons.md:14`），
超时重试可能让同一条消息出现两次。所以 outbox 采用**最多一次（at-most-once）**：

| 状态 | 含义 | 会不会自动再发 |
| --- | --- | --- |
| `pending` | 已登记，确定没发 | 会（正常派发） |
| `sending` | 正在调 CLI | 进程崩溃后不重发，超 5 分钟转 `unknown` |
| `sent` | CLI 返回成功 | 不会 |
| `failed` | CLI 返回失败；**可能已送达**（如超时） | 不会，面板/群里可人工「重发」 |
| `unknown` | 崩溃在发送中间，结果未知 | 不会，同上 |
| `dropped` | 超过有效期（进度类 30 分钟）未发出 | 不会 |
| `seeded` | 开启通知时的历史基线，只占位 | 不会 |

- 派生 → 以 `key` upsert `pending`（已存在任何状态的同 key 行则跳过）→ 单飞泵按 `maxPerPump`（默认 3）
  顺序发送 → 逐条落 `sent/failed`。发送永远在状态写事务**之外**，慢也不阻塞轮询。
- **首次启用不补发**：`notify.enabled` 从关到开时，把当前全部候选写成 `seeded` 占位并记 `baselineAt`；
  之后只发新事件。避免一开开关就收到几十条历史。
- 人工重发（面板按钮或群里「重发 T-XXXXX」）把该行改回 `pending` 并清空 error；这是唯一的重发入口。
- 保留：`sent` 行 90 天 / 2000 行（保留 sent 是为了幂等键不被重放），`failed/unknown` 保留到人工处理或 30 天。

## 5. 群内反馈（命令）

解析位置与评估确认相同：**intake 之前**（`engine.js:2507` 同步、`:2675` 事件），命令消息被消费，
绝不会变成新需求或新工单。两条命令语法互不重叠，执行顺序：`handleNotifyCommand` → `handleReviewCommand`。

### 5.1 工单短码

- `ticketCode(id)`：对工单 id 做 sha1，取前 5 个字符映射到 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`
  （与评估短码同一字母表，去 0/O/1/I），显示为 `T-XXXXX`；纯函数、无迁移、面板与消息里一致。
- 命中多单（5 字符 32^5≈3300 万，概率极低）或输入完整 `tkt_…` 时按完整 id 处理；仍歧义则回执要求完整 id。
- 短码不只用于命令：新工单的标题 / 正文 / 追加要求里写 `T-XXXXX`，`references.js` 会用 `resolveTicketCode`
  反查工单，按与完整 id 相同的方式把报告（无报告则正文）注入 worker 任务；查不到就列在「未找到或没有内容」里。

### 5.2 命令表

| 命令 | 动作（复用面板同一条路径） | 回执要点 |
| --- | --- | --- |
| `知道了 T-XXXXX` | 标记该工单当前通知已读；同一 episode 不再重复推送 | 「已知悉；工单状态未变，验收/回答仍需处理」 |
| `回答 T-XXXXX <文本>` | `answerTicket`（≤4000 字，恢复执行） | 「已回答，继续执行」/「该单没在等你回答」 |
| `重试 T-XXXXX` | 失败/闸门阻塞/worker 失联的 resume（执行器 claim 幂等） | 「已重新排队」/「正在执行」 |
| `停止 T-XXXXX` | `requestStop` | 「已请求停止」/「已结束，无需停止」 |
| `发布 T-XXXXX` | 发布 MR（干跑完成 / 未推送的下一步） | 「已开始发布」/「allowPush 未开，无法发布」 |
| `验收 T-XXXXX [备注]` | 验收入口（同面板） | 「已验收」/「还没部署，不能验收」 |
| `拒绝 T-XXXXX <原因>` | 拒绝验收（必填原因） | 「已拒绝，原因已记录」 |
| `重发 T-XXXXX` | 重发该单最近一条 `failed/unknown` 通知 | 「已重发」/「没有失败的通知」 |
| `接单/忽略 <4位>` | 评估确认（已有，不改） | 已有 `reviewAck` |

- 解析只接受**精确命令形状**（`^命令\s+T-[字母表]{5}\s*参数$`），普通聊天「重试一下这个」不会命中。
- 权限：`notify.allowSenderIds`，为空时回落到 `review.allowSenderIds`。设置页把两者合并成一份「允许在群里操作的人」名单，保存时同时写进这两个键。
- 名单可以填人名：保存时用来源页配置的 Octo 令牌执行 `octo-cli bot space-members --keyword <名字>`（LIKE 搜索）解析 uid；
  唯一命中就换成 uid，多命中或查不到就报错不保存；已保存的 uid 会经 `bot user-info` 回显人名。无权限的命令**也要回执**
- 回复有效期：`notify.expireHours`（1–168，默认 24）对所有「需要人回复」的通知生效（评估确认、失败、闸门、待回答、待验收、合并/发布）。
  超过窗口后群内 `回答/重试/停止/发布/验收/拒绝` 回执「已超过回复有效期，请到面板处理」；`知道了` 与 `重发` 不受影响。
  评估确认行仍按自己的 `expiresAt` 判定（窗口同源）。
  （「只允许指定操作人」，同 `reviewAck` 的 `not-allowed`），但消息仍被消费。
- 所有回执 `Superagent:` 开头、一句话，避免自己触发自己；回执失败只记日志。
- 命令本身不推进工单以外的副作用：验收/停止/发布都走现有 route 的实现，`withTicketClaim` 保证重复命令不会开两个 run。

### 5.3 命令在群里的可见性

只处理 `octo.watchChatIds` 里的群（轮询本来就只看这些群）。没有独立的运维群，所有命令都发生在
已被监听的群里；`notify.allowSenderIds` 管「谁能操作」，`octo.allowSenderIds` 管「谁能触发新工单」，
两个列表可以不同。

## 6. 配置契约

`live.json` 新增一段，默认关闭（升级不打扰）：

```jsonc
"notify": {
  "enabled": false,
  "allowSenderIds": [],     // 空 = 回落到 review.allowSenderIds（设置页合并成一个输入，双写）
  "types": {                // 缺省项取默认值，见 §3
    "intake": true, "failure": true, "gate": true, "question": true,
    "accept": true, "merge": true, "publish": true, "delivered": true,
    "merged": true, "closed": true, "started": false
  },
  "silence": { "from": "", "to": "" },   // "22:00"/"08:00"；静默期内挂起非紧急事件，紧急（失败/提问/闸门）照发
  "maxPerPump": 3,
  "perTicketSeconds": 60,                  // 同一工单两条进度之间至少隔这么久
  "digest": { "enabled": false, "time": "09:00" }   // 按来源群各发各的，无需选群
}
```

需要同步的四处（每次改配置都必须一起改，否则存进去不生效）：

1. `lib/live/config.js`：`defaultLiveConfig().notify` + 归一化（`types` 只认白名单并回退默认值；
   `silence` 校验 `HH:MM`；`digest.time` 校验 `HH:MM`）。
2. `lib/live/live-json.js` `FIELDS`：`notify.enabled`、`notify.allowSenderIds`、`notify.types`、
   `notify.silence`、`notify.maxPerPump`、`notify.perTicketSeconds`、`notify.digest.enabled`、
   `notify.digest.time`（`types` 需要一个新的校验器，沿用现有 `string-map` 的写法）。
3. `client/src/settings.js`：「通知」组（开关、可操作人、各类事件开关、静默、限流、每日摘要开关+时间），
   保存走 `SETTINGS_SAVEABLE` 加 `'notify'`。
4. `locale/`：中英文 key（`node scripts/check-keys.mjs` 会卡）。

## 7. 面板

不新增页签，三处小改动：

- **概览**（`overview.js`）：待办箱下面一行「通知」——`已发 N · 失败 M · 待发 K`，失败时给「查看/重发」，
  没开通知时给「去设置开启」。
- **设置 → 通知**：配置 + 最近 20 条投递（时间/类型/工单/渠道/状态/错误首行），`failed/unknown` 行有「重发」；
  每日摘要的开关与时间也在这一组。
- **执行详情**（`live-ui.js` 工单时间线）：把该工单的通知按发送时间插入（可选，P1）。

API：

| 路由 | 作用 |
| --- | --- |
| `GET engine/notifications?limit=50` | `{items, counts, notify:{enabled, seeded, baselineAt}}` |
| `POST engine/notification/:id/resend` | `pending` 重置 + 触发泵；未知 id 404 |

`status()` 增加 `notify: {pending, sent, failed, unknown, lastAt, digest:{enabled,time}}`（只加字段，不动现有 `inbox`）。

## 8. 接入点

| 时机 | 位置 | 做什么 |
| --- | --- | --- |
| 每次成功轮询后（非 dry-run） | `pollSync` 落盘之后、`pollEvents` 同位置 | `await this.pumpNotifications({loaded})`（内部含每日摘要检查） |
| 每次 run 结束 / 校验 tick / 人工动作（answer/resume/accept/reject/publish/stop）后 | `executor.js` 的 persist 之后、`engine.js` 对应 route 返回前 | 同上（不 await 阻塞响应可 `void`，但需 catch） |
| 消息消费前 | `pollSync:2507`、`pollEvents:2675` | `if (await this.handleNotifyCommand(...)) continue` |
| 配置保存后 | 下一次轮询 | 检测 `enabled` 变 true 且 outbox 未 seed → 写基线 |

泵的实现约束：

- **单飞**：`if (this.pumping) return`；用 Promise 串行，不并发调 CLI。
- **快照派生**：读 `this.state.state` 与 `deriveInboxItems(...)`，不读盘、不持锁；发送在锁外。
- **失败不冒泡**：任何 `sendText` 异常只写 outbox 与 `this.log`，不能让轮询/执行失败。
- **dry-run 不泵**、`notify.enabled=false` 不泵、无 client 时保持 `pending` 并回 `{skipped:'not-configured'}`。

## 9. 噪音、静默与限流

- **事件天然一次性**：key 带 `runId/iid/headSha`，不会按轮询次数重复；同一问题修好再坏是新 key。
- **同单节流**：两条非紧急通知间隔 < `perTicketSeconds` 时留 `pending` 下一轮再发；紧急（failure/question/gate）不受限。
- **静默时段**：只挂起 `delivered/merged/closed/started/digest`；`silence` 为空默认关闭。
- **每轮上限**：`maxPerPump`，避免一次故障恢复把积压全部倒进群里；剩余下一轮继续。
- **过期**：进度类 `expiresAt = 30 分钟`，需要人类的 24 小时；过期行 `dropped`，不发陈旧消息。

## 10. 内容与安全边界

- 只发这些字段：工单标题（截 60）、短码、仓库名、MR/UAT 链接、闸门名、错误首行（截 200）、
  worker 问题（截 400）、报告正文（截 800）、摘要里的计数与最多 3 条要点。绝不发 diff、完整日志、token、
  绝对路径（错误文本里的 stateDir 前缀在模板层剥掉）。
- 用户输入（消息原文、worker 问题）先压成单行再拼接，防止伪造 `Superagent:` 前缀或换行注入命令形状。
- 命令权限与 intake 权限分离：能在群里发命令的人不必自动获得触发新工单的资格，反之亦然。

## 11. 测试

| 文件 | 覆盖 |
| --- | --- |
| `lib/live/notify.test.js`（新） | 短码稳定/互异；命令解析（合法、大小写、完整 id、普通聊天不命中、超长）；模板（前缀/截断/单行）；派生表：每个状态组合 → 期望 key 集合，`started` 关闭时不产出，dismissed 不产出，dry-run 不产出 |
| `lib/live/outbox.test.js`（新） | 同 key 不重复；`sending` 超时→`unknown`；`pending` 才可发；过期→`dropped`；保留与 2000 上限；seed 基线 |
| `lib/live/engine.test.js` | 泵两次只发一次；`sendText` 抛错只落 `failed` 不抛；命令被消费且不建单；无权限回执；未知短码回执；`回答` 恢复执行；`停止/验收` 状态不符时回执；review 命令仍正常；摘要：按来源群各发一条、只含本群工单、空群不发、同日不重发、关开关不发 |
| `scripts/render-check.mjs` | 设置页「通知设置」组（含评估确认与每日摘要）渲染 |
| `scripts/check-keys.mjs` | 中英文 key |
| 手工 | dev 实例（独立端口 + `DSH_SUPERAGENT_STATE_DIR=/tmp/…`）+ 测试群：接单→闸门失败→群里 `重试`→提问→`回答`→部署→`验收`；把摘要时间设到 1 分钟后验证一条摘要；重启实例确认不重发；断网制造 `failed` 后 `重发` |

## 12. 分期

| 期 | 内容 | 验收 |
| --- | --- | --- |
| **P0** | outbox + 6 类事件（intake/failure/gate/question/accept/delivered）+ 短码 + 命令（知道了/回答/重试/停止/验收/拒绝）+ 设置组 + 概览失败提示 + 全部测试 | 一条需求从进群到验收，全程群里能看到、能操作 |
| **P1** | 每日摘要（设置开关）+ merge/publish/merged/closed/started + `发布`/`重发` + 静默/节流 + 面板投递列表 | 每天早上一条摘要；合并/发布节点群里可见 |
| **P2** | 被忽略消息的回执（依赖 `requireMention`/admission 落地）、通知镜像到两个群、将来不同事项 @ 不同人 | — |

## 13. 备选方案与否决理由

| 方案 | 否决理由 |
| --- | --- |
| 在 `executor.js` 每个状态赋值处直接 `sendText` | 二十多处模板重复、无幂等键、重启重放、测试分散；派生式只读最终状态 |
| 复用 `inbox.json` 当投递台账 | inbox 条件消失即自动 resolve，进度消息不该消失；语义混在一起后两者都难解释 |
| 至少一次（失败自动重试） | 服务端无幂等键，超时重试会出现两条一样的通知；人更烦重复，选择最多一次 + 人工重发 |
| 通知写进 `live-state.json` | 投递是外部副作用台账，与引擎事实不同生命周期；还会把状态文件继续撑大 |
| 每条被忽略的消息都回执 | 刷屏；且今天没有「是否在对我说话」的判定（`requireMention` 解析但未实现） |
| 新建通知页签 | 七页签已满；通知的价值在群里，面板只需要状态和重发入口 |
| 单独配置一个摘要群 | 现在只有一个群，多一个必填字段没有收益；按来源群分组天然支持以后多群，且每群只看自己的事 |

## 14. 决策记录

2026-12-01 已定：

1. **不做运维群**：通知只回来源群；系统异常继续只在面板。将来要做时新增 `system` 类型与目标渠道即可。
2. **不做 `@` 提醒**：目前监听群里只有一个人；等「不同事项需要不同人处理」时再做（发送端 mention 结构
   尚未验证，届时先对测试群验证一次）。
3. **模板固定中文**，不做多语言与按群改文案。
4. **每日摘要要做**，带设置开关与发送时间；按来源群各发各的。

剩余不阻塞实现的细节（落地时按本文默认值即可）：摘要时间默认 `09:00`；事件开关初始值见 §3；
`started` 默认关；静默时段默认为空。
