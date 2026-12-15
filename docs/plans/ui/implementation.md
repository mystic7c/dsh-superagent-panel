# UI-01 / UI-02 联合实施记录

本轮依据 [产品设计 §11.4](../../product-design.md#114-前后端联合交付与-ui-切片)和 [UI 规格](../../ui-redesign.md)推进；UI-04 随审阅与协作路径实施。前后端由本会话 Codex 实际执行。当前为内嵌 Host 的局部实现，不扩大独立 Engine、岗位实例、Octo 或 C2/C3 的开放范围。

## 核实的数据与改动

| UI / 业务路径 | 权威字段或接口 | 当前实现和边界 |
| --- | --- | --- |
| UI-01 需要你 / 目标工作区 | `GET engine/goals` 的 `needsHuman`、原因、允许动作与下一步 | 优先展示需要你的目标；显式筛选在当前浏览器会话保存。目标表保留总览，选中后显示目标侧栏与宽工作区，窄容器保留返回入口 |
| UI-01 人工决定与 UI-04 换版 | `ac.confirm` 的 `expectedRevision`、`expectedTarget`、`requestId` | 打开审阅时冻结上下文，理由与候选核对勾选是提交前置；换版保留理由、清除旧勾选，显式打开当前版本后重核。Host 保留最终版本与权限校验 |
| UI-01 回执 / UI-04 结果未知 | 写响应 `receipt` 和 `GET engine/goal/:id/validations` 的原始 verification | 回执直接返回持久记录，显示实际身份、版本、理由、时间和记录 ID。网络或 5xx 后先读台账，按同一请求和内容匹配；未找到时只允许同请求同内容重试。历史目标明确无候选回执 |
| UI-02 任务集合 | `projection.tickets`，每项 `id/state/bot/acIds/runId/candidate/lifecycleStage/workflowNodeId` | Host 投影全部本目标任务，独立于总队列最近 50 行；61 单回归覆盖终态与跨目标隔离。客户端去重，当前执行字段优先，观察指纹不作为工单 |
| UI-02 成员与阶段 | `participants`、当前任务、节点 lifecycleStage | 阶段/成员使用同一集合，未分配与阶段待核对不漏卡；有工作流阶段时按实际阶段分组，旧记录保留兼容映射。成员展示配置身份/真实 Bot，不能冒充独立岗位实例；协作链与抽屉的当前持单不包含已结束的历史任务 |
| UI-02 动效与 UI-04 连续性 | 稳定工单 ID + 已读取快照 | 首读不演出，单卡位置变化使用 650ms 可中断飞行；同帧两张以上卡片换位改为 160ms 原地淡入，避免飞行副本交叉遮住状态文字。临时副本在本面板过渡层中、对读屏隐藏，结束/取消清理。两种分组卡宽一致，动态 reduced-motion 取消位移，跨目标不连线 |
| UI-04 宿主适配 | 宿主 `--dsw-alias-*` 经 `--sa-*` 与原型语义层 | 两种主题始终读取 Host token，支持系统浅色而宿主手动深色；审阅布局适配窄容器，Esc 和抽屉焦点限定本插件，不关闭宿主设置背后的目标 |

提交理由上限 1000 字，与 Host 存储一致。操作者由服务器记为 `local-operator`，共享本机身份；客户端提交的 actor 不被采信。这没有新增独立账号 RBAC。

## 同一联合样本与证据范围

隔离 DSH 0.3.0-rc.1，独立 `DSH_HOME`、profile `ui-review`、随机端口及状态目录 `/tmp/dsh-ui-round-1213/state`。临时 Git 仓库的 `G-000001`、`AC-ORD-005` 在审阅中从 r2 / `candidate-ui-1213-next` 换到 r3 / `candidate-ui-1213-final`。Ego 页面实际观察到理由保留、旧确认清除与提交禁用；重新核对后经 Host 落账，持久记录 `acreq-0a511dc2c59766b01135ad2475b28fdb`，实际操作者 `local-operator`。候选字符串是隔离样本标识，不是本轮插件交付的 Git SHA。

泳道使用另行明确标识的三单布局夹具：`tkt_ui_impl`、`tkt_ui_review`、`tkt_ui_unassigned`，经真实 Host 投影并在实际页面分组。它们没有真实 Agent 执行，也不证明跨岗位交接。成员数组顺序没有交接方向，正式视图不据此绘制箭头。

本机截图、HTTP/回执、检查日志与动效采样放在 `verification/ui-ux-2026-12-13/`（Git 忽略），逐帧原件在 `.impeccable/review/motion/normal-ego`、`reduced-ego`。技能录制器因全页持续状态动画无法达到 rest 而未产出有效录制；替代证据是 Ego 对实际 WAAPI 暂停时间线的多帧采样，不能证明实时帧率或无卡顿。独立动效审阅发现裁切后已修复并复采，第二轮结论为 fix：行边界裁切、首帧尺寸跳变与最终底部留白已修复，多卡同时移动时仍可能相互遮住局部状态文字；未获得 ship 结论，后续需设计不遮挡路径或安全降级。

验证等级：L1 清单/构建与组合检查通过（技能脚本对 `files` 中无 `client.js` 提示一条警告；实际导出和下发路径是 `client/index.js`）；L2/L3/L4 在隔离 Host 核实；L5 覆盖本轮换版/回执路径、手动明暗主题、英语主入口、390px 与 reduced-motion，英语人工审阅表单已在隔离实例逐字段实测（1500px 与 390px 两档，字段、按钮与禁用条件见 `verification/ui-ux-2026-12-14/review-form-en-fields.json`）；Host 生成的中文原因文本在英文界面仍原样显示，见未完成第 6 条。无 L6 Desktop 安装或用户验收，不把这些记录当真实业务 UAT。

## UI-03 读取时间与「状态已更新」（2026-12-14）

| UI / 业务路径 | 权威字段或接口 | 当前实现和边界 |
| --- | --- | --- |
| UI-04 来源读取失败或 Host 离线 | `usePanelModel` 的 `updatedAt`（上次成功 `engine/status` 的时间）与 `usePoll` 的 `error` | 顶栏把失败写在明处：`读取失败 · 最后可信 HH:mm` + 「刷新状态」按钮，缓存内容保留（不再只藏在 `title`）。`error` 只影响这一句，不替换数据 |
| UI-03 读取时间 vs 最近有效推进 | `engine/goals` 的文档对象身份 + `goal.lastActivityAt` | 目标工作区同一行写「读取于 HH:mm」与「最后活动 …」：前者只在 `GET engine/goals` 返回新文档时前进（`usePoll` 的 `same()` 会回传上一个对象，心搏不算推进），后者是 Host 的有效推进时钟 |
| UI-03 状态已更新 | 目标签名（`state`/`phase`/`lastActivityAt` + `progress.passed|total|manualPending|conditions` + `tickets[id,state,workflowNodeId]`） | 轮询看到签名变化时显示 `状态已更新 · 刚刚`（`role=status` 常驻 live region，8 秒自清），不逐帧演出；切换目标不算更新。签名变而数据未到（加载中）不提示 |

隔离实例（`DSH_HOME=/tmp/dsh-en-home`，状态 `/tmp/dsh-ui03-1214/state`，样本 `G-000001`）在真实浏览器核实：中文 `读取于 11:48` / `状态已更新 · 刚刚`，英文 `Read 11:42` / `Updated · just now`；用 CDP 拦截 `*engine/status*` 等一个 30s 轮询后，顶栏中文 `读取失败 · 最后可信 11:49`、英文 `Read failed · last trusted 11:43`，两条都有「刷新状态」且 `tabIndex=0`；390px 下 `scrollWidth == innerWidth == 390`、「读取于 / 最后活动」换行不溢出；`prefers-reduced-motion: reduce` 下提示为静态文本。证据：`verification/ui-ux-2026-12-14/stage03-*.png` 与 `stage03-live-evidence.json`。

## UI-01/UI-02「需要你」工作台（2026-12-15）

| UI / 业务路径 | 权威字段或接口 | 当前实现和边界 |
| --- | --- | --- |
| UI-01/UI-02 逐项待办 | `GET engine/goals` 的 `projection.attention`（`kind`/`scope`/`acId`/`nodeId`/`target`/`revision`/`since`） | Host 把 `needsHumanKind` 已决定的等待展开为稳定 id 的待办行（人工 AC、等待人的工作流节点、验证台账、规格缺口/漂移、仓库、限额、停止、未知原因兜底）；`workflow` 节点投影补 `updatedAt`；只读、不改 `needsHuman` 口径。旧 Host 缺字段时客户端按同一 `needsHumanKind` 与既有字段回退 |
| UI-02 工单级待办归组 | `GET engine/inbox` 的 blocking item `refs.goalId` | `deriveInboxItems` 在工单存在 `goalId` 时把它带进 `refs`，目标可分组；未关联目标的 blocking 工单单独成组。非 blocking 项仍属于系统问题，不进入待办板 |
| UI-01/UI-04 待办板交互 | `GoalTable` 上方 `NeedsBoard`，中英字典 | 目标类待办点击选中目标并在工作区聚焦对应 AC / 节点 / 区块；工单类待办点击打开工单抽屉；已停止/已完成目标不在待办板重复出现；`inbox` 读取失败显示提示与重试；390px 列内换行 |

## UI-04 目标投影 nextAction / needsHumanReason 双语 twin（2026-12-15）

| UI / 业务路径 | 权威字段或接口 | 当前实现和边界 |
| --- | --- | --- |
| UI-04 目标下一步与需要你原因 | `GET engine/goals` 的 `projection.nextAction` / `needsHumanReason` | 中文原文保持不变，新增 `nextActionI18n` / `needsHumanReasonI18n`（`{code, values}`）；覆盖完成/收口、停止、排队（含被阻塞）、仓库缺失、工作流节点等待（按 `taskRole` 细分）、规格缺失/解析失败/自举、轮次/工单/token 限额、AC 范围缺失、规格漂移、人工 AC 待确认（普通/部分漂移/多条）、等部署、无工单、AC 未知、等验收与默认轮次。values 只含数据；保持 `needsHuman` / `needsHumanKind` 口径 |
| UI-04 客户端回退 | `client/src/cockpit.js` 的 `needsReasonText` / `nextActionText` | 使用 `codedText` 按 code 渲染当前语言；无 twin 或未知 code 时回退 Host 原文。目标表紧凑态下一步、目标工作区下一步/横幅/停止说明、人工 AC 空态与通用待办项均已接入 |

`client/src/i18n.js` 的 `reason` 组新增 51 条 `goals.next.*` / `goals.reason.*` 中英词条；`scripts/check-keys.mjs` 确认 Host 554 codes / 636 静态 twin 出现与占位符一致。单元测试 `lib/live/goals-i18n.test.js` 覆盖人工 AC、规格缺失/解析、工作流节点、停止/完成/排队/限额的原文与 twin 并存；`scripts/render-check.mjs` 覆盖中文 twin、英文切换与未知 code 回退。隔离实例（`DSH_HOME=/tmp/dsh-en-home` 临时 `preference: en`，状态复制自 UI-03 样本）真实浏览器核实 G-000001 工作区英文下一步/横幅为 `Workflow node verify-acs is waiting for a human decision...`，无中文字符残留；截图在 `verification/ui-ux-2026-12-15/goal-en.png`、`needs-board-en.png`。

### 目标活动台账双语 twin（2026-12-15 续）

- `lib/live/goals.js`：`addActivity` 接受并持久化 `textI18n`（仅接受 `{code, values?}` 对象，非法值丢弃但保留原文），打开/排队/手动开始/停止（自定义备注不配 twin）/规格就绪与合入/规格变化/解阻/限额/关联工单/验收/完成/自动开始等直接写入的活动都带稳定 code；`project()` 的 `activity` 投影透出 `textI18n`。
- `lib/live/engine.js`：`spec.ask` / `spec.nudge` 节流与已发记录、起草工单、请求停止子工单、群内「收到」确认写入 `textI18n`。
- `client/src/cockpit.js`：`ActivityBlock` 用 `codedText` 渲染 `textI18n`，未知 code 回退 Host 原文；`client/src/i18n.js` 新增 26 条 `goals.activity.*` 中英词条。
- 验证：`lib/live/goals-i18n.test.js` 新增活动持久化、非法 twin 丢弃与默认/自定义停止备注用例（12/12）；`scripts/render-check.mjs` 报告 657 项通过、1 项既有跳过、0 失败（含活动台账中英与未知 code 回退断言）；`node scripts/check-keys.mjs`（580 Host reason codes / 662 静态 twin）；`node scripts/gates.mjs` 14/14（236.3 秒）。隔离英文实例（状态含带 `textI18n` 的活动条目）真实浏览器核实新写入的关联工单/完成活动显示英文；历史无 twin 的活动与人工纠偏原文按回退显示中文；截图在 `verification/ui-ux-2026-12-15/activity-en.png`。

尚未覆盖的 Host 中文程序说明仍包括 `inbox` 标题/摘要、剩余 `goalError` 细节与部分状态投影文案，见未完成。

## UI-05 设置保存前生效预览（2026-12-15）

| UI / 业务路径 | 权威字段或接口 | 当前实现和边界 |
| --- | --- | --- |
| UI-05 保存前影响预览 | `settingsPatchOf` 后的 patch + `engine/status`（`load`、`review.counts`）+ `engine/goals` 投影 | `settingsImpactOf(group, draft, { data, goals })` 生成影响行：引擎开关、暂停接单/派发、执行器/自动执行/推送/合并、轮询间隔、监听群/发送者、Worker 路由、评估模型、通知；同时列当前在跑/排队/等待人工工单数与进行中/排队目标数；无变化返回空。旧 Host 缺 `engine/goals` 时退化为工单负载与通用说明 |
| UI-05 保存前预览呈现 | 设置页 dirty 保存区与高风险确认块 | dirty 时显示「生效预览」面板（标题/说明/影响列表）；高风险确认在变更清单后并列影响列表；中英字典与 `.sa-impact` 样式同步；不宣称改写已确认契约、历史 Run 或证据 |

当前配置模型没有预算上限、试点或岗位实例字段，相应产品设计 §4.7 行未生成预览；仓库编辑已有字段级 diff，未另加影响列表。`scripts/render-check.mjs` 覆盖纯函数与 dirty 设置页/高风险确认中的预览 DOM 断言；隔离实例切换自动执行开关后页面显示 `生效预览`（在跑 0 / 排队 2 / 等待人工 1、进行中目标 1），截图在 `verification/ui-ux-2026-12-15/settings-impact.png`。

## 未完成与下一步

1. 真实 C1 材料已复验（2026-12-14，见本页与 handoff）：G-000002 的 5 条 AC、模板/节点/终点、候选 `cand_4d835131806e0392`、真实工单 `tkt_8bf445bf938d4ea4` 的候选差异（2 文件 +17 −1）与闸门未通过都按真实值显示；但原始台账记录未归档、候选 commit 对象已回收，逐 AC 终局状态与「请求补证」业务动作仍未覆盖。若要有逐 AC 原件，需要从原工作区取回 `workflow/G-000002/records` 再复验一次。
2. 交接方向、岗位实例和动态计划需要新的权威事件/实例实体。当前只呈现 Bot 与任务归属，不虚构交接消息或方向动画。
3. 原 Run 退出未知、未知用量及预算冻结继续使用既有受控路径；本轮没有解除历史 G-000002 的冻结，也未调度新模型。
4. UI-03 只做到「快照变化 → 状态已更新 + 可回查活动」：没有权威事件源，断连期间跨多个阶段的真实事件流不可重建；Host 的 24h 停滞播报尚未在客户端目标行联动显示，也没有在客户端另设停滞阈值（阈值归 Host `stalled()`）。UI-05 成员/设置的联合切片、独立 A0 服务/桥接/迁移及真实 Octo 仍按原计划继续。全量 AC 汇总分类不因此改判通过。
5. 当前视图仍是 30 秒轮询；大规模任务渲染与真实推送能力需要负载验证。动效未做实时帧率验收。多卡同帧换位已按独立审阅结论降级为原地淡入（`lib/live/board-motion.test.js` 覆盖「两张同时移动不生成飞行副本、单卡仍飞行」）。隔离实例真实浏览器复核：3 张卡换组只发 3 个 160ms opacity 动画、零飞行副本与零过渡层，55ms 时三张卡同处 0.46 不透明度且各在自身泳道，单卡飞行路径仍只有 DOM 层断言。
6. Host 原因已改为「原文 + 稳定 code」双发（`<field>I18n = {code, values}` 附加字段，不动字符串契约）：AC 侧 `verification.no-record|stale-revision|stale-spec|stale-ac-text|stale-target|stale-environment|manual-needs-human|conflict|failed|blocked|not-run|no-verdict|missing-evidence|unreadable-evidence`，工作流侧 `workflow.ac-open|candidate-confirmed|ledger-unreadable|contract-missing` 与 `ledger.unreadable`，共 19 条双语；`lib/live/verification.test.js`、`lib/live/workflow-run.test.js`、`lib/live/goals.test.js` 断言 code 与原文并存，`scripts/render-check.mjs` 断言英文渲染、占位符填充与未知 code 回退。其余族仍没有 code：`lib/live/workflow-run.js` 除上述三处外还有近百条 `reason:` 程序文案与 16 条 `summary:`，`lib/live/executor.js` 的交付持有/闸门文案与 `lib/live/engine.js` 的投递错误同理；台账读不出时若原因是读盘错误（`store.readProblem`）仍只有原文。补这些时沿用同一约定：先在 Host 加 `<field>I18n`，再在 `client/src/i18n.js` 的 `reason.` 组补双语，客户端 `codedText` 自动生效；不要按中文字符串猜。
