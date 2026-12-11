# 目标面板原型（goal-cockpit）

`docs/goals-direction.md` 的可交互落地稿。单文件、无依赖，直接双击 `goal-cockpit.html` 打开；
数据是内置 fixture，交互全部在本地完成，不连 Host。行为与契约以 `docs/goals-direction.md` §13 为准，
本文件只管布局、状态与文案。

| 画面 | 截图 | 打开方式 |
| --- | --- | --- |
| 驾驶舱 · 按阶段 | `goal-cockpit-1440.png` | 默认 |
| 驾驶舱 · 按成员 | `goal-cockpit-bot-1440.png` | `?view=bot` |
| 驾驶舱 · 待确认（群内确认卡） | `goal-cockpit-queued-1440.png` | `?goal=G-000122` |
| 驾驶舱 · 已叫停（叫停清单） | `goal-cockpit-stopped-1440.png` | `?goal=G-000121` |
| 驾驶舱 · 只看需要你 | `goal-cockpit-rail-filter-1440.png` | `?filter=need` |
| 驾驶舱 · 规格自举（缺用例规格） | `goal-cockpit-bootstrap-1440.png` | `?state=bootstrap` |
| 群内确认卡 · 缺规格自举 | `goal-cockpit-confirm-bootstrap-1440.png` | `?modal=confirm:invoice` |
| 用例规格抽屉（来源 / 版本 / 解析告警） | `goal-cockpit-specs-1440.png` | `?drawer=specs:G-000123` |
| 候选 AC 抽屉（范围外现象） | `goal-cockpit-candidates-1440.png` | `?drawer=candidates:G-000123` |
| AC 对照表抽屉（本轮验收状态） | `goal-cockpit-ac-1440.png` | `?drawer=ac-table:G-000123` |
| 规格 AC 表（六列原文） | `goal-cockpit-spec-ac-1440.png` | `?drawer=spec-ac:G-000123` |
| 执行队列（原执行页入口） | `goal-cockpit-queue-1440.png` | 顶栏「队列 3」或 `?drawer=queue` |
| 工单详情（分支 / worktree / 闸门） | `goal-cockpit-ticket-1440.png` | `?drawer=ticket:T-8F2E` |
| 确认卡 · 收款（AC 摘要） | `goal-cockpit-confirm-receipt-1440.png` | `?modal=confirm:receipt` |
| 流水（来源 / 触发 / 评估） | `goal-cockpit-flow-1440.png` | `?screen=flow` |
| 成员 | `goal-cockpit-members-1440.png` | `?screen=members` |
| 设置（来源 / 运行 / Worker / 派单 / 仓库 / 写权限 / 变更历史） | `goal-cockpit-settings-1440.png` | `?screen=settings` |
| 设置 · 仓库（规格路径与探测结果） | `goal-cockpit-settings-repos-1440.png` | `?screen=settings&pane=repos` |
| 设置 · 运行（目标模式 / 执行器 / 收敛） | `goal-cockpit-settings-runtime-1440.png` | `?screen=settings&pane=runtime` |
| 成员 · 编辑工作记忆 | `goal-cockpit-notes-1440.png` | `?screen=members&member=claude`（点「编辑」） |
| 空态（还没有目标） | `goal-cockpit-empty-1440.png` | `?state=empty` |
| 流水空态 | `goal-cockpit-flow-empty-1440.png` | `?state=empty&screen=flow` |
| 新建目标确认卡 | `goal-cockpit-newgoal-1440.png` | `?modal=new` |
| 宿主断线 | `goal-cockpit-offline-1440.png` | `?state=offline` |

URL 参数：`screen=flow|members|settings`、`flow=source|trigger|evaluation`、`member=<botId>`、
`pane=<settingsPane>`、`goal=<goalId>`、`filter=need|queued|stopped`、`view=bot`、`state=empty|offline|loading|bootstrap`、
`drawer=<kind>:<payload>`（`issue`、`specs`、`candidates`、`ac-table`、`spec-ac`、`queue`、`ticket`、`member`、`evidence`、`report`）、
`modal=new|confirm:<optionKey>`。
页面上的跳转会把当前状态写回 URL，刷新可复现。

驾驶舱里有两处规格入口，都在证据条下方：**规格**（来源 / 版本 / digest / 解析告警 / 台账只存引用）与
**候选 AC**（范围外现象登记为候选，由后续目标承接，不塞进本目标验收）。缺用例规格的目标（见 `?state=bootstrap`）
不在主流程里硬等：先跑交付型「起草用例规格」、群里确认 AC 内容、规格 MR 按仓库规则合入，再进入收敛第 1 轮。
设置 → 仓库里能看每个仓库的探测结论（层级 / 缺口 / 下一步），行尾「重新探测」只弹示例结果。
执行页删除后：队列在顶栏「队列 N」，工单详情从队列行、现象抽屉或成果包进入；队列抽屉里保留手工建单与暂停执行器。
规格 AC 表（六列）与 AC 对照表（本轮验收状态）是两张表，入口都在规格 / 条件抽屉里。

原型内的「演示一轮 / 重置」只是把 fixture 跑一遍，用来核对状态流转（失败 → 返工 → 复验 → 终点），
不是产品功能。主题只做了浅色；落地时颜色换成 `--dsw-alias-*` token。


## 原型对齐的检查

`client/src/prototype-css.js` 是从 `goal-cockpit.html` 复制出来的原型 CSS（`node scripts/sync-prototype-css.mjs` 重新生成，
不要手改）。规则只有类名真被渲染时才生效，所以另有一个清单式检查：

```
node scripts/proto-parity.mjs
```

它维护一份固定块清单（当前 172 块），逐块确认「面板源码里发出了该原型类名或它的别名」且
「原型 CSS 里确有该规则」。要新增一个照原型做的块，把它加进清单；要故意不做，就在脚本的注释里写清原因，而不是让它悄悄缺着。
它也已经接进 `scripts/render-check.mjs`（CI 跑的那个闸门），所以清单缺块会让闸门红灯。
落地面板共用 DSH 页头，流水、成员、设置不再重复渲染原型的 `page-bar`；这一处取舍写在清单与覆盖率脚本中。

## 原型 CSS 的覆盖率

`npm run proto:coverage`（静态分析，不需要浏览器）回答一个比例问题：从原型复制进来的规则里，有多少条的类名在面板里
真的有渲染点。脚本自己打印当前数字（**665 条原型规则、live 531、dead 134**，另有 74 个类落在 9 个有名字的桶里）——
这里不写死，免得又一次落后于代码。

未命中的规则分两类处理，不存在「悄悄缺着」：

- **有名字的桶**：`shell` / `overlays` / `demo-only` / `different-shape` / `markup-examples` / `drawer-inner` /
  `member-drawer-inner` / `skeleton-shapes` / `demo-chrome`，每个桶在脚本里写了理由（外壳归宿主、只有一种对话框与抽屉、
  演示态的产物用 toast 等）。`--strict` 会在「桶外的死规则」或「桶里点的类原型已删掉（stale omission）」时红灯。
- **还没接上的原型节点**：直接出现在死规则清单里，没有进桶，就是下一轮要做的活。

## 数值层的检查

`npm run proto:values`（静态分析）比较「面板自己的样式」和「从原型复制进来的样式」：因为复制进来的那份在 `PANEL_CSS`
之后注入，同 specificity 时原型赢；所以只有**面板选择器 specificity 更高**、且同一个属性写了不同值的声明，才是
「复制了原型 CSS 却被自己的值盖掉」的真问题。

每一处这样的覆盖都要进脚本的 `ALLOWED` 并写清原因（例如深色下墨色填充圆点的文字要取页面底色、成员栏选中名加粗、
面板独有的 `kv-row` 行内变体），`--strict` 会在名单外的覆盖上红灯。

这两条静态线守的是「类名/结构/优先级」；像素级还需要在 1440 宽下用 `getComputedStyle` 逐块比对（`docs/goals-direction.md`
§13.9 的双基线：类名/结构靠清单，具体数值靠量）。

## 像素级：`npm run proto:pixel`

类名对齐证明「元素上有那个类」，覆盖率证明「原型有那条规则」，`proto:values` 证明「面板没有把自己的值盖在原型上」。
三者都算不出一个像素：规则存在、类名也在，原型的选择器仍可能因为祖先不匹配而不生效。

`scripts/proto-pixel.mjs` 补这一段：用 headless Chrome 打开原型与面板各一页，对每个原型类名读出
**getComputedStyle**，只比原型自己声明过的属性（字号/行高/颜色/内边距/圆角/边框/间距/阴影），在四个页面
（驾驶舱 / 流水 / 成员 / 设置）各比一遍。

```bash
npm run proto:pixel -- --url "http://127.0.0.1:5211/?token=…"            # 独立 dev 实例的地址
npm run proto:pixel -- --url "…" --width 1280 --only cockpit          # 换视口 / 只扫一页
npm run proto:pixel -- --url "…" --only cockpit --goal G-000002       # 钉住某个目标（默认挑自举目标）
npm run proto:pixel -- --url "…" --shots /tmp/shots                   # 同时把两边的页面存成 PNG
```

- 宽度与高度不参与比较（面板跑真实目标，原型跑 fixture，内容长度本来就不同）。
- 同一块在两边处于**不同变体**（warn 条件 vs info 条件、不同工单状态）时跳过，并在输出里列出来，不当缺陷报。
- `--allow name.prop,name` 放行有意的差异（会打印为 allowed，数量可见）。
- 抽屉也在这套比较里：原型点 `[data-open-queue]`、面板点顶栏「队列 N」，两边都取一次计算样式。抽屉打开时原型容器带 `is-open`，
  这是挂载差异不是视觉变体，签名比较时忽略。
- 改过名的类名（`.member`→`.sa-panes`、`.mn-item`→`.sa-bot-row`）在测量时同时认原型名与别名，否则每个改名块都会被记成「原型有、面板没有」。
- 原型页自己的切页签用 `.nav [data-nav]`；`.sa-proto` 只存在于面板，拿它当选择器会让三次导航点击全部落空（1.5.182 修）。
- 退出码：有未放行差异即 1；面板没渲染出来即 2。

当前覆盖（2026-12-07 实测，实例 5211）：4 个页面 + 3 张抽屉 = 7 个面，1440 宽 **583 对、0 处未放行差异**。

其中驾驶舱 139、队列抽屉 123、工单抽屉 129、成员抽屉（需目标有参与者，脚本会遍历左栏找一个有协作链的目标）——
看不到的面会输出 `surface skipped (needs data)`，说明的是这台实例的数据，不是样式不一致。

`one-sided`（实测量 130 项）逐条列出但不判失败，归类为：不在该面打开（`modal*`/`toast`/`drawer-*`）、
数据状态（`collab*`/`node*`/`spec-*`/`state`/`tag`/`card*`，选中目标没有参与者或工单时）、
命名差异（原型 `tag`/`state` 与面板 `sa-tag`/`sa-state`）。
