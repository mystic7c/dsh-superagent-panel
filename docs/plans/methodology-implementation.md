# Superagent Panel 方法协议与执行格式设计

- 状态：Draft（设计基线，待实施；不代表当前代码已实现）
- 日期：2026-12-15
- 适用范围：`dsh-superagent-panel` 自身，以及所有通过本面板进行开发实现的受管项目
- 目标：把 UXD + DDD + SDD + TDD 从文档约定变成面板可解析、可裁决、可阻断的**开发规范**与**产品执行格式**，让所有受管项目程序化遵守，并保持稳定、高效
- 参考来源：CRM 仓库 `docs/standards/workflow.md`（v3.4）、`architecture.md`（v1.2）、`testing.md`（v1.1）、`documentation.md`（v1.2）、`templates/*`；本仓库现有 `docs/product-design.md`、`docs/system-requirements.md`、`docs/ui-redesign.md`、`docs/reference/*.md`、`docs/ac-orch-progress.md`
- 关联现状：`docs/handoff.md`、`docs/delivery.md`、`docs/self-development.md`、`docs/reference/goal-contract.md`、`docs/reference/workflow-contract.md`、`docs/orchestration-detailed-design.md`

> 实施说明：本文是后续开发的依据。每个切片按仓库 GitFlow 从 `develop` 开 `feature/**`/`docs/**` 分支，写 `changelog.d/` 碎片，遵守 `AGENTS.md` 的最低检查与闸门；本文不改变任何既有运行目标的契约、预算或授权。

---

## 1. 背景与问题

面板已经具备目标契约、固定工作流、候选冻结、逐 AC 验证台账、闸门证据、回执与隔离验证等机制，但方法论目前主要靠：

- 仓库自己的 `AGENTS.md` / `workerInstructions` 文本；
- `docs/specs/use-cases/*.md` 的六列 AC 表（`lib/live/specs.js`）；
- 模型生成的自由文本报告与人工评审；
- 分散在各仓库的文档规范。

存在以下缺口：

1. **方法论不可执行**：UXD/DDD/SDD/TDD 只是人读规则，面板运行时不会检查 SPEC 是否包含 UXD/DDD 合同、场景是否有正常/异常/不变式类型、评审是否覆盖四维、测试是否先失败。
2. **SPEC 格式单一**：当前只解析六列 AC 表（`parseAcTable`），没有功能级 SPEC、元数据、registry、职责 owner、状态（Draft/Ready/Superseded）。
3. **证据约束不完整**：`validateVerification` 已绑定 contractRevision/specDigest/target/environment，但不区分场景类型、不要求“单测/契约”类记录带可定位的测试/追踪引用，也没有 Red 证据结构。
4. **评审不可结构化校验**：`review-code` 只有自由文本 + `verdict` JSON；没有架构/契约/UX/数据与副作用四维结论。
5. **所有受管项目没有统一入口**：新仓库接入时没有强制补齐规范；存量仓库没有兼容迁移路径；全局策略与仓库差异无配置模型。

---

## 2. 目标、范围与非目标

### 2.1 目标

- **G1 方法即数据**：方法定义是版本化、机器可读的 Method Pack，不是长提示词。
- **G2 规格即契约**：功能 SPEC 是唯一业务事实来源，机器可解析、可冻结、可检测漂移。
- **G3 运行时强制**：接入、开目标、派单、闸门、验证、验收、交付每个状态转换点都程序化校验；不合规阻断或进入 `shadow` 告警。
- **G4 证据可追溯**：每个场景 ID → 测试/闸门证据 → 评审结论 → 候选/环境绑定；人工 AC 与未知永不被程序冒充。
- **G5 稳定且高效**：纯函数、fail-closed、版本/digest 固定、错误带 `file:line`、复用现有台账；只加载范围相关内容，确定性检查优先，模型只做语义判断。
- **G6 全项目覆盖**：所有使用面板开发的项目默认执行同一方法协议；仓库可通过 `sa-method.json` 补充路径/规则/检查命令；存量仓库有显式兼容与迁移通道。

### 2.2 非目标

- 不搬 CRM 的 Java/Maven 五层、Spring Bean、Flyway、Squad/Loop/固定岗位或 DBA 术语。
- 不强制所有项目使用同一种语言生态；协议与检查器必须语言无关，仓库可提供命令覆盖。
- 不自动替人做业务决定、不自动合并/发布、不修改已完成的运行历史。
- 不以代码量、文档篇幅作为质量指标。
- 不在本设计中启用新的自动巡检或 Loop 任务。

---

## 3. 方法论内核与适配原则

| 方法 | 在面板中的含义 | 载体 | 强制点 |
| --- | --- | --- | --- |
| UXD | 用户目标、入口/路由、页面状态（loading/empty/error/offline/read-only/duplicate-submit 等）、反馈文案、双语 twin、可访问性、主题、390px、动效与 reduced-motion | SPEC 第 2 节 + `docs/ui-redesign.md` 等设计系统 | 结构检查 `builtin:spec`、render-check、check-states、隔离浏览器验证 |
| DDD | 统一语言、限界上下文、聚合/不变式、状态机、事务/幂等/并发、跨域事件与副作用、Host/Client 分层与依赖方向 | SPEC 第 3/4 节 + `docs/standards/architecture.md` | `builtin:architecture`、四维评审、接口/副作用测试 |
| SDD | 每项功能唯一主 SPEC，统一约束开发、测试、评审；需求/原型/报告不能另立验收标准 | `docs/specs/<domain>/<feature>.md` + `registry.json` | `probeSpecRepo`、契约冻结 `specDigest`、漂移拒绝 |
| TDD | 场景 ID 稳定；先写失败测试 → 最小实现 → 重构；保存真实 Red/Green 证据 | SPEC 第 7 节六列场景表 + `docs/evidence` + 面板 `verification` 台账 | 场景先测后写提示、Red 上报、trace 闸门、`validateVerification` |

沿用现有规则并成文化：

1. **单一来源**：每个功能/限界上下文只有一个主 SPEC owner；派生文档/原型/报告不定义验收。
2. **冲突处理**：用户明确的新要求先改 SPEC 再实现；代码与有效 SPEC 不一致按 BUG 处理；两份文档冲突先明确 owner 与替代关系；架构现实与目标不一致时记录既有偏差，不借机扩大改造、不新增未说明偏差。
3. **风险分级**：L（文档/无行为变化）、M（有清晰契约的局部功能/BUG/UI/i18n）、H（持久化/迁移、权限/访问、预算/未知用量、停止/未知退出/外部副作用、候选/验证/验收绑定、DSH 宿主适配/路由/插槽/文案契约、删除/退役）决定执行深度。
4. **四项自审**：架构、契约、UX、数据与副作用（原 DBA 的适配版），由 `review-code` 结构化产出并绑定候选。
5. **诚实边界**：机器能校验结构、存在性、版本绑定和输出摘要；不能证明“测试先写”的时序或语义质量，只能按 `verifier.kind` 如实记录（worker/judge/program/human），不伪造 Red。

---

## 4. 总体设计：三类载体与一条主线

```text
Method Pack（面板内置 profile + 仓库 sa-method.json）
    定义：什么是合规的 SPEC / 场景 / 证据 / 评审 / 检查
        │ 解析与校验
        ▼
Spec Format（docs/specs/** + registry.json + 六列场景表）
        │ 冻结为
        ▼
Execution Record（goal contract / 节点输出 / verification / 闸门 acResults / 评审 JSON / 工件 / 回执）
        │ 投影
        ▼
面板驾驶舱 / 工单详情 / 证据与合规报告
```

主线：

```text
仓库接入 probe → 初始化/升级方法包 → 目标草案与预检 → 确认并冻结契约
→ 节点任务包注入方法段 → 实现上报 Red/Green → 闸门含 method 检查与 acResults
→ 独立四维评审 → 逐 AC 验证台账 → 交付/pr-ready → 合规投影与证据
```

---

## 5. Method Pack 协议

### 5.1 内置 profile

新增 `lib/method/sa-method.v1.js`（纯数据与纯函数），并提供 `lib/method/index.js` 统一导出：

```js
export const METHOD_PROTOCOL = 'sa-method/1'
export const METHOD_PROFILE = 'sa-method@1'

export const METHOD = Object.freeze({
  protocol: METHOD_PROTOCOL,
  profile: METHOD_PROFILE,
  specs: { kind: 'spec-v1', dir: 'docs/specs', registry: 'docs/specs/registry.json' },
  scenarios: {
    idPattern: '^AC-[A-Z0-9]+(?:-[A-Z0-9]+)*-\\d+$|^[A-Z0-9]+(?:-[A-Z0-9]+)*-(?:H|E|INV)-\\d+$',
    requireKinds: ['H', 'E', 'INV'],
    evidenceTypes: ['单测', '契约', 'UAT', '人工'],
  },
  review: { dimensions: ['architecture', 'contract', 'ux', 'data-effects'] },
  risk: {
    highGlobs: ['**/migrations/**', '**/live-json.js', '**/goal-access.js', '**/workflow-store.js', '**/verification.js'],
    mediumGlobs: ['client/src/**', 'lib/live/**'],
  },
  checks: {
    spec: 'builtin:spec',
    trace: 'builtin:trace',
    architecture: 'builtin:architecture',
    docs: 'builtin:docs',
  },
  autonomy: { allowHighRisk: false, allowUatAutoVerify: false },
})
```

约束：

- `protocol` 不认识的仓库配置必须拒绝（与现有 `workflow.template` 未知即 400 的语义一致），不能静默降级。
- 方法包是**系统所有**；仓库配置只能收窄或补充，不能放宽：人工 AC 不可程序通过、通过必须有证据引用、未知保持未知、证据必须绑定版本/环境/摘要。
- 新增的语言生态差异用 `checks.*` 的命令覆盖解决，不改协议。

### 5.2 仓库配置 `sa-method.json`

受管仓库根目录可选的机器配置（缺省用内置默认）：

```json
{
  "protocol": "sa-method/1",
  "profile": "sa-method@1",
  "specs": {
    "kind": "spec-v1",
    "dir": "docs/specs",
    "registry": "docs/specs/registry.json"
  },
  "scenarios": {
    "requireKinds": ["H", "E", "INV"],
    "testGlobs": ["lib/live/*.test.js", "scripts/render-check.mjs"]
  },
  "risk": {
    "highGlobs": ["src/migrations/**"],
    "mediumGlobs": ["src/**"]
  },
  "checks": {
    "spec": "builtin:spec",
    "trace": "builtin:trace",
    "architecture": "builtin:architecture",
    "docs": "builtin:docs"
  },
  "architecture": { "baseline": "docs/standards/architecture-baseline.json" },
  "evidence": { "dir": "docs/evidence" }
}
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `protocol` / `profile` | 协议与 profile 版本；未知值在 probe/目标开立时按错误报出，未配置使用内置默认 |
| `specs.kind` | `spec-v1`（新）或 `ac-table`（存量兼容）；`specs: null` 保持现有“关闭规格解析”语义 |
| `specs.dir` / `specs.registry` | 仓库内相对路径，不能绝对路径或含 `..`（沿用现有 `specsOrThrow` 校验） |
| `scenarios.idPattern` | 覆盖默认场景 ID 正则，沿用 `repo.specs.idPattern` 的兼容位置 |
| `scenarios.requireKinds` | 每份 SPEC 必须包含的场景类型；`spec-v1` 默认强制 H/E/INV |
| `scenarios.testGlobs` | `builtin:trace` 扫描的测试/检查文件 |
| `risk.highGlobs` / `mediumGlobs` | 影响范围推断风险等级，用于决定闸门/评审深度 |
| `checks.*` | `builtin:*` 或用空格分割的命令（在候选工作树执行）；命令只能收窄检查范围，不能关闭硬校验 |
| `architecture.baseline` | 既有架构偏差基线，只阻塞新增违规（参照 CRM 的 baseline 模式） |
| `evidence.dir` | 可选的仓库内证据目录约定，用于 docs 检查 |

### 5.3 面板全局与仓库配置

- `live.json` 增加全局默认：

```json
{
  "method": {
    "profile": "sa-method@1",
    "mode": "enforce"
  }
}
```

- `repo.method` 可选覆盖（profile、paths、checks、risk、mode）；合并优先级：系统硬约束 > `repo.method` > 全局 `method` > 内置默认。
- `mode`：
  - `enforce`：不合规阻断（新建仓库默认）；
  - `shadow`：照常执行但只写合规告警/证据，不阻断推进（用于存量仓库迁移和灰度）；
  - 存量 `ac-table` 仓库默认按 legacy 兼容运行（视为 `shadow` 的规格部分），直到显式升级。
- 配置修改走现有 `updateRepoDefinition` / `updateLiveConfig` 保存校验与 `snapshotLiveConfig` 快照；不直接手改文件生效。

### 5.4 版本与冻结

- 契约记录 `methodProfile`、`methodDigest`（profile + 生效仓库 method 配置规范化后的 sha256）。
- `nodeInputDigestOf` 与工单输入包含 `methodDigest`；方法包或仓库方法配置变化会使旧节点结果 `stale`（复用现有机制）。
- 新 profile 发布只作用于新目标；已运行目标保留其 pinned profile/模板版本，与 workflow 模板版本策略一致。

---

## 6. Spec Format 协议

### 6.1 SPEC 文档与 frontmatter

- 路径：`docs/specs/<domain>/<feature>.md`（小写 kebab-case，稳定路径，文件名不带版本号；版本记在正文/frontmatter，Git 保留历史）。
- 头部：

```md
---
spec_id: UI-IMPACT
version: v1.0
status: Draft            # Draft / Ready / Superseded
ownership: ui.settings-impact
risk: M
supersedes: []
related: []
---
```

- 正文必备章节（不适用写“不涉及”及原因）：

| 章节 | 内容 |
| --- | --- |
| 1. 用户目标与不包含项 | 用户角色、目标、使用场景、非目标 |
| 2. UXD 交互契约 | 入口/路由；列表/表单/字段/校验/交互；loading/empty/error/offline/read-only/duplicate-submit/success 状态；反馈文案与 i18n code twin；可访问性、主题、390px、动效与 reduced-motion |
| 3. DDD 领域契约 | 统一术语、限界上下文、聚合/实体/值对象、不变式、状态机、事务/幂等/并发、跨域事件与副作用 |
| 4. 落位与依赖（Host/Client 分层） | 端/层、文件或模块、职责、依赖的公开入口、对应场景 ID |
| 5. 数据/存储与迁移 | `live.json`/台账/SQLite schema、原子写入、脱敏、删除影响矩阵、迁移与恢复 |
| 6. Host API / 动作契约与权限 | 路由/动作、参数/响应、错误码与 i18n twin、权限与数据边界、重复请求/未知结果/回执 |
| 7. 验收场景（TDD 输入） | 六列场景表，见 6.2 |
| 8. 验证计划与证据索引 | 各场景适用层次（单测/契约/UAT/人工）与证据位置 |
| 9. 未决项与影响 | 未决业务问题、影响与兼容性 |
| 10. 变更记录 | 版本/日期/来源/修改章节/原因 |

- 状态语义：`Draft` 表示契约存在缺口或待核验；`Ready` 必须有明确需求或审阅依据；`Superseded` 必须指明替代者。大文档仍为 `Draft` 时，可用“已确认范围”小节只确认本次章节/场景。

### 6.2 场景表六列规范

保持 `parseAcTable` 现有六列契约，不做破坏性改列：

| 编号 | 标题 | 场景（Given） | 动作（When） | 预期（Then） | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| `UI-IMPACT-H01` | 设置影响预览显示 | patch 含自动执行开关且存在在跑/排队工单 | 保存前打开设置页 | 显示影响行与当前负载计数 | 单测 |
| `UI-IMPACT-E01` | 旧 Host 缺 goals 数据 | `engine/goals` 不可用 | 渲染设置页 | 退化为工单负载与通用说明，无异常 | 契约 |
| `UI-IMPACT-INV-001` | 预览只读 | 任意草稿修改 | 查看预览 | 不修改 Host 状态、契约或历史 Run | 契约 |

规则：

- 场景 ID 必须符合 `scenarios.idPattern`；新 `spec-v1` 使用 `<SPEC-ID>-H<nn>` / `-E<nn>` / `-INV-<nn>` 后缀表达类型（正常/异常边界/不变式），类型由 ID 后缀派生，不新增第 7 列。
- 兼容既有 `AC-*` 编号：`ac-table` 模式继续全部接受；`spec-v1` 如沿用 `AC-*` 需满足 `idPattern` 且 `requireKinds` 检查会按配置提示补充 H/E/INV 场景。已有编号一律不改，避免破坏历史追溯。
- `证据类型` 必须且只能命中一个：`单测`、`契约`、`UAT`、`人工`。语义映射：

| 证据类型 | 含义 | 典型 verifier |
| --- | --- | --- |
| 单测 | 纯业务规则/单元断言 | `program`（测试命令/闸门 acResults）、`judge`（受限条件） |
| 契约 | API/存储/集成/契约验证、渲染回归 | `program`、`judge`（受限条件） |
| UAT | 真实环境/用户旅程验证 | 真实环境证据（`full-verify`/部署绑定）、`human` |
| 人工 | 必须由人确认的决定/验收 | 仅 `human` |

- 每份 `spec-v1` 至少 5 条场景、至少 1 条人工场景（沿用现有 probe 缺口规则），并满足 `requireKinds`。
- 场景行解析保持 `lib/live/specs.js` 的严格行为：6 列完整、编号唯一、未知证据类型报错、错误带行号。

### 6.3 `registry.json`

```json
{
  "protocol": "sa-method/1",
  "specs": [
    {
      "spec_id": "UI-IMPACT",
      "path": "docs/specs/ui/settings-impact.md",
      "version": "v1.0",
      "status": "Draft",
      "ownership": "ui.settings-impact",
      "supersedes": []
    }
  ]
}
```

`builtin:spec` 校验：`spec_id`/path/version/status/ownership 与正文 frontmatter 一致；ownership 不重复；路径存在且位于仓库内；场景 ID 全局唯一；`Superseded` 有替代者；本地 Markdown 链接有效。

### 6.4 解析与探测扩展

- 保留 `parseAcTable(markdown, { idPattern })` 行为与所有现有测试；新增 `parseSpecDoc(markdown, options)`：
  - 解析 frontmatter；缺 frontmatter/字段报 `{line, message}`；
  - 校验必备章节标题（允许配置化标题别名）；
  - 复用六列表格解析，返回 `{ ok, meta, sections, acs, uses }` 或 `{ ok:false, error:{line,message} }`。
- `probeSpecRepo(repo)` 按 `repo.specs.kind` 分支：
  - `ac-table`：现状完全不变；
  - `spec-v1`：扫描 `specs.path` 下所有 `.md`（排除 README），读取 `registry.json`，返回：

```js
{
  level: 'none' | 'draft' | 'complete',
  kind: 'spec-v1',
  specsPath, registryPath,
  specs: [{ specId, version, status, ownership, path, acCount, missingSections }],
  acCount, acs, uses,
  digest,                       // 覆盖全部 SPEC 原文 + registry 元数据，稳定排序
  gaps: [], error: { file, line, message } | null,
  methodProfile, methodDigest,
}
```

- 缺口包括：无规格目录、无 registry、frontmatter 缺失/非法、必备章节缺失、场景类型不足、无人工 AC、少于 5 条 AC、解析错误、ownership 重复、链接失效。
- 缓存沿用现有按 `origin/<baseBranch>` ref sha 的 `gitProbeCache`；`specsOrThrow` 接受 `kind: 'spec-v1' | 'ac-table'`，并校验 `registry` 相对路径。

---

## 7. 执行记录与运行时强制关卡

### 7.1 契约冻结与目标预检

- `lib/live/verification.js` 的 `buildContract` 扩展：

```js
{
  revision, specDigest, specRef,
  methodProfile, methodDigest,
  risk: 'L' | 'M' | 'H',
  acs: [{
    id, title, digest, evidence,
    kind: 'H' | 'E' | 'INV' | undefined,   // 由场景 ID 后缀派生，兼容旧 AC 为 undefined
  }]
}
```

`acDigest` 继续基于 `id|title|scenario|action|expected`，`kind` 由 ID 派生不改变现有摘要兼容。

- `lib/live/goals.js` 的 `workflowContractOf` / 契约初始化写入 `methodProfile`/`methodDigest`/`risk`。
- `lib/live/engine.js` 的 `goalDraft` / `autonomyPreflight` / `openGoal` 增加方法预检：
  - `repo.methods.mode=enforce` 且 `spec-v1` probe 非 `complete` → 拒绝开启 workflow 目标，返回可诊断错误（带缺失项）；
  - 只允许创建/复用 `spec.draft` 草稿工单（升级为方法初始化模板，产物包含 `sa-method.json`、`docs/standards`、`docs/templates`、`docs/specs/registry.json` 与用例规格骨架）；
  - `H` 风险目标与 `autonomy` 开启：默认要求 `allowHighRisk`，否则预检阻断或要求人工确认；`shadow` 模式写合规告警不阻断。
- 契约确认卡/API 展示并确认：SPEC 路径/版本/状态、场景列表与类型、风险、适用检查、未决项。

### 7.2 提示词与任务包：系统级 method 段

- `lib/live/prompts.js` 新增：

```js
PROMPT_ORDERS.method = 130  // brief 100 → method 130 → conventions 140 → botRole 160 → skills 170
PROMPT_SECTION_NAMES.method = 'superagent:worker:method'
```

- 优先级（预置在 method 段文本）：系统硬边界 > Method Pack > 仓库 `AGENTS.md`/`workerInstructions` > Bot notes/目标纠偏。
- `lib/live/executor.js` 的 `workerBrief` 注入 Method Pack 摘要：profile 版本、本范围 SPEC 文件与章节、场景 ID 列表、分层/依赖规则、测试约定、Red/Green 上报要求、当前风险等级适用的检查。
- `lib/live/workflow-run.js` 的 `workflowBrief` 节点角色扩展：

| taskRole | 必须输出的结构化内容（```json 代码块） |
| --- | --- |
| `draft-requirements` / `design-solution` | 覆盖 UXD（流程/状态/文案/可访问性）、DDD（上下文/不变式/事务/跨域）、受影响 Host/Client 层与文件、风险等级、逐场景验证计划、未决问题 |
| `implement` | 变更说明 + 触及场景 ID + Red 证据引用（见 7.4）+ 测试/检查命令与结果 |
| `review-code` | 四维评审 JSON（示例见 13.3）：`verdict` 为 `pass` 或 `fail`；`dimensions` 含 `architecture`/`contract`/`ux`/`dataEffects`，每维含 `verdict` 与 `findings[]`；另有 `scenarios[]`、`evidenceRefs[]` |
| `validate-acs` / `verify-acs` | 继续由程序求值台账；不依赖模型自由文本 |
| `investigate` / `re-test` | 沿用现有 schema，增加受影响场景 ID 与证据引用字段 |

- `roleReportProblemDetail` 校验结构完整性：缺章节/缺维度/缺场景覆盖时节点不判成功，按现有失败路由（回实施/环境等待/人工）处理。

### 7.3 工作流模板版本升级

现有模板不原地改，新增版本；旧版本保留给已运行目标：

- `change@4`：
  `draft-requirements`（输出 UXD/DDD/风险 schema）→ `confirm-contract`（人工，确认 SPEC 范围）→ `design-solution`（结构化设计/分层/依赖）→ `implement`（Red 证据 + Method brief）→ `gates`（含 method 检查，acResults 映射 AC）→ `review`（四维 JSON，独立且绑定候选）→ `validate-acs` → `deliver` → `pr-ready`。
- `validation-only@2`：同样要求四维 review 与证据类型约束。
- `converge@3`：`test`/`merge-findings`/`implement` 增加场景与 Red 证据约束；`full-verify` 继续产出程序 acResults。
- `investigate-change@2`：调查输出增加受影响场景与 UXD/DDD 影响分析。
- 模板仍由 `templateOf` + `templateDigest` 固定；`nodeInputDigestOf` 纳入 `specDigest`/`methodDigest`/风险范围（现有已含 contract/specDigest/target/node/upstream，补齐 method 字段）。

### 7.4 Worker 报告工具与 Red 证据

- `lib/live/worker-tools.js` 增加报告事件类型 `red` 与工具 `superagent_report_red`（或在 `superagent_set_verify` 增加 `phase:'red'`，二选一实施时确定，推荐独立工具便于 schema 校验）：

```text
superagent_report_red:
  scenarioIds: string[]   // 必填，本次行为变更/修复对应的场景 ID
  command: string         // 复现失败的命令
  exitCode: number        // 非 0
  artifact: string        // 失败输出文件或摘要路径
```

- `readWorkerReport` 增加 `red: [...]` 列表并沿用上限截断；`appendReportEvent` 校验 `scenarioIds` 非空、`command` 非空。
- 执行器把 Red 记录持久化为带 sha256 的 artifact 引用；implement 节点 outputs 记录 `redEvidence`。节点成功条件（可配置）：
  - `spec-v1` 下本次相对基线新增/修改的行为场景必须有 Red 记录覆盖；
  - 纯重构/文档/基础设施变更没有可测行为时允许为空，但需在报告中说明原因；
  - 记录标记为 `verifier.kind: 'worker'` 声明证据，不冒充程序证据；事后补的测试标为回归测试。
- 证据文本沿用 `evidence.js` 的脱敏与裁剪规则；artifact 大小受限，不把完整日志写入状态文档。

### 7.5 闸门与内置方法检查

新增 `lib/method/check.js`（纯函数为主，接受工作树路径与 method 配置），由执行器在现有闸门阶段**自动并入**（仓库 `repo.gates` 无需手工复制脚本；`checks.*` 可换成仓库命令）：

| 检查 | 内容 | 输出 |
| --- | --- | --- |
| `builtin:spec` | registry/frontmatter/必备章节/六列/场景 ID 唯一/`requireKinds`/人工 AC/链接 | 失败 `file:line` |
| `builtin:trace` | SPEC 每个场景 ID 至少在 `scenarios.testGlobs` 文件或声明的闸门 `acResults` 中出现；未知 ID 报错；报告未覆盖场景 | 场景覆盖表 |
| `builtin:architecture` | 按 method 配置/`architecture` 规则的 import 方向、分层、循环检查；读取 baseline 只阻塞新增违规；无配置则跳过 | 新增/失效违规 |
| `builtin:docs` | changelog 碎片格式、文档链接、evidence 目录约定（沿用/扩展 `check-docs` 思路） | 文档差异 |

- 现有闸门 `acIds` + 输出 ```` ```json {"acResults":[...]} ``` ```` 仍是逐 AC 程序证据的主入口（`gate-evidence.js` 的 `parseGateAcResults` / `writeEvidenceArtifactWithIntegrity`），不改变其语义。
- method 检查默认只做结构/追踪校验，不强行声明 `acIds`；仓库可以让某个检查（如 trace 或测试命令）声明 `acIds` 并输出 `acResults`，为对应场景提供程序证据。
- 闸门结果进入 `acceptance` / 工单步骤，失败阻止提交/推送/交付（沿用现有闸门流程与失败分类）。

### 7.6 验证台账收紧与自主推进边界

`lib/live/verification.js`：

- `validateVerification` 增加/收紧：
  - 契约中场景必须存在；`kind` 来自契约；
  - `单测`/`契约` 证据的 `evidenceRefs` 必须包含可定位的测试/断言引用、闸门 acResults 工件或 trace 命中（不能仅一段文字）；通过记录仍必须带 evidenceRefs；
  - `UAT` 必须带部署/环境绑定（复用 `deploymentBindingOf` 与既有环境校验）；
  - `人工` 只接受 `verifier.kind === 'human'`；
  - 新增可选 `traceRef`（测试文件/用例名/闸门 id），供 trace 与追溯展示。
- `evaluateAcs` 的 passed/failed/blocked/not-run/conflict/unverified 与失效规则（stale/unbound/missing-evidence）保持不变；缺任何证据不通过。
- 自主推进 `autoVerifyAcs` 收紧：
  - 前置：四维 review JSON 全维度通过、`builtin:trace` 通过、目标绑定同一候选/`specDigest`；
  - 仅允许 `单测`/`契约` 证据类型；`人工` 永远留给人；`UAT` 仅当 `autonomy.allowUatAutoVerify` 且有真实环境证据（部署/full-verify）时才可，默认关闭；
  - H 风险场景默认不自动通过（`autonomy.allowHighRisk=false`），需要程序证据 + 人工确认或显式放开；
  - 不确定/缺数据保持等待，不做兜底通过。

### 7.7 投影、UI 与入口

- `goals.project()` / `engine/workflow` 投影增加 `compliance`（供驾驶舱与工单详情读取）：
  - `specId/version/status/risk/methodProfile`、场景覆盖与类型计数、Red 证据、四维评审结论、未覆盖项与 gap；
  - 不合规/缺失项进入 `attention`（复用现有 `NeedsBoard` 待办机制，新增 kind）。
- `client/src/cockpit.js`：
  - 新建目标/确认契约卡展示 SPEC 基线、场景列表（类型/证据类型）、风险、适用检查、未决项；`shadow` 显示告警样式而非阻断；
  - 目标工作区/工单详情展示方法合规与四维评审摘要。
- `client/src/settings.js`：仓库设置展示/编辑 method 配置（profile、路径、检查命令、模式）与 probe 合规报告；全局方法策略只读或按权限编辑，保存走现有 diff/快照流程。
- `client/src/i18n.js`：所有新错误/状态/标签补中英词条（`check-keys` 校验 code/占位符/静态 twin）。
- Host API（`index.js`，沿用 `/superagent/api`）：
  - `POST engine/repo/:id/probe` / 仓库 probe 响应增加 `method` 合规报告（向后兼容新增字段）；
  - 目标动作新增/调整：`method.init`（建方法初始化/升级草稿工单，内部复用 `spec.draft` 模式）；错误码带 `errorI18n` twin；
  - `spec.draft` 工单正文升级为 Method Pack 初始化模板（包含 registry、standards/templates 骨架与现有 AC 缺口）。
- `scripts/check-states.mjs` / `scripts/check-routes.mjs` / `scripts/render-check.mjs` 增加新状态、路由与渲染断言。

### 7.8 动作/接口变化汇总（实施对照）

| 位置 | 变化 | 兼容性 |
| --- | --- | --- |
| `lib/live/specs.js` | 新增 `parseSpecDoc`；`probeSpecRepo` 按 kind 分支返回 method 合规信息 | `ac-table` 行为不变 |
| `lib/live/repos.js` / `live-json.js` | 新增 `method` 归一化/校验/快照；`specs.kind` 支持 `spec-v1` | 旧配置缺省 ac-table |
| `lib/live/goals.js` / `engine.js` | 契约字段 `methodProfile/methodDigest/risk`；预检与 `spec.draft` 升级；`method.init` | 旧目标缺字段保持旧行为 |
| `lib/live/prompts.js` / `executor.js` / `workflow-run.js` | method 提示段、节点结构化产物、四维评审解析、Red 证据读取 | 旧模板版本不受影响 |
| `lib/live/workflow.js` | `change@4` 等模板版本 | 旧版本保留 |
| `lib/live/worker-tools.js` | `red` 事件类型 + 工具 | 旧四工具行为不变 |
| `lib/method/*` | 新内置检查器 | 新文件 |
| `lib/live/verification.js` | 证据类型/场景类型/traceRef 校验；`autoVerifyAcs` 条件 | 旧记录格式兼容（缺字段按规则判定） |
| `lib/live/gate-evidence.js` / `executor.js` | 自动并入 method 闸门检查 | 现有 gates/acIds 不变 |
| `client/src/*` / `index.js` | 投影/UI/API 新字段与 i18n | 新增字段，旧客户端忽略不崩 |

---

## 8. 稳定与高效设计

### 8.1 稳定性

- **确定性核心**：解析/校验/风险判定/契约构造/求值全部纯函数，返回 `{ ok, errors, file, line }`，不抛底层异常给 UI。
- **fail-closed**：未知 protocol/profile/template/spec status、缺字段、解析失败、未知场景、缺证据一律拒绝或等待，不静默降级。
- **版本与摘要固定**：method profile/digest、template id/version/digest、contractRevision、specDigest、acDigest、candidate id/commit、target/environment 全部进契约与验证记录；变化自动使旧输入/证据 stale。
- **持久化复用**：`WorkflowStore` 的原子写入、锁、fence、`appendRecord`、回执幂等、预算/停止保护不变；新记录仍走同一台账。
- **兼容与审计**：旧 `ac-table` 格式、旧模板版本、旧记录、历史结论不改写；新增字段可忽略；模式切换有配置快照与活动记录。
- **反例可测**：畸形 SPEC、重复 ID、缺章节、伪造 review JSON、过期 specDigest、伪造 acResults、缺 Red 证据、绕过证据引用等都要有失败测试。

### 8.2 高效

- **结构化而非长提示**：method 段只注入本节点/本范围必要的规则与场景切片，不把整套规范复制进 prompt。
- **范围渐进披露**：只把目标 scope 选中的 SPEC 文件/章节/场景写入 `workflowBrief`；`probeSpecRepo` 已有 ref-sha 缓存继续复用。
- **确定性检查优先**：`builtin:*` 检查在工作树内以 JS 纯扫描完成，毫秒级；模型只做 draft/design/review 的语义判断。
- **零额外账本**：不新建第二套验证/证据系统；复用 contract、ledger、verification、gate-evidence、artifact、evidence.js、receipts。
- **风险决定深度**：L 级（文档/无行为变化）仅轻量检查、不强制 Red/完整模板；M 级标准流程；H 级追加异常/副作用/兼容/恢复验证与人工确认。
- **去重与幂等**：inputDigest/templateDigest/specDigest 使未变化节点不重跑；重放请求与回执按现有 `requestId`/attempt 幂等。
- **有界**：报告/工件/prompt 沿用现有大小上限（`REPORT_FILE_MAX_BYTES`、`evidence` 限制、工件截断标记），避免状态文档膨胀。

### 8.3 指标（写入投影/活动，不设虚荣 KPI）

- SPEC 完整率与 gap 分布；场景覆盖（按证据类型）；首轮闸门通过率；返工轮次与失败分类；评审阻塞项按四维分布；spec drift 次数；人工澄清次数；blocked/unknown 比例；method 闸门耗时。未知项标“未采集”，不编造数字。

---

## 9. 兼容与迁移

1. **新仓库**：接入后 probe 发现无方法包 → 提示并可创建“方法初始化”草稿工单（`method.init`/`spec.draft`）→ 工单走现有执行器/闸门/PR 合并到集成分支 → 之后目标默认 `enforce`。
2. **存量 `ac-table` 仓库**：保持 `specs.kind='ac-table'` 与现有行为完全兼容；可逐步把 `docs/specs/use-cases/*.md` 登记/迁移到 `spec-v1`（补 frontmatter、章节与 registry，不破坏既有 AC ID 与历史证据）。
3. **存量 `spec-v1` 仓库的灰度**：`mode=shadow` 先运行并输出合规报告，不阻断；稳定后切 `enforce`；切换记录在配置快照与目标活动。
4. **升级路径**：
   - 方法 profile 升级：新目标生效，旧目标保留 pinned 版本；提供 `method.init` 升级草稿工单更新仓库 `sa-method.json`/模板/检查命令；
   - 工作流模板升级：`change@3 → change@4` 只对新建/显式重开的目标生效；已运行目标 pin 在旧版本。
5. **面板自举（dogfood）**：先给 `dsh-superagent-panel` 自身加 `sa-method.json` 与 `docs/standards`（方法规范、架构、测试、文档），再以 `shadow` 观察，最后 `enforce`；面板自开发工单与其他受管项目走同一套协议。

---

## 10. 实施切片与验收

每个切片独立交付、独立 `changelog.d` 碎片，合入前跑 `node scripts/gates.mjs`（必要时新增门禁）并写隔离验证证据。

### S0：方法协议与 SPEC 解析（基础）

- 新增 `lib/method/sa-method.v1.js`、`lib/method/index.js`、`lib/method/check.js`（先实现 `builtin:spec`）。
- 扩展 `lib/live/specs.js`：`parseSpecDoc`、`probeSpecRepo` kind 分支、registry 校验、method 合规报告；保留 `parseAcTable` 原行为。
- 扩展 `lib/live/repos.js` / `live-json.js`：`method`、`specs.kind='spec-v1'` 归一化与保存校验。
- 测试：`lib/live/specs.test.js` 或新增 `lib/live/method-spec.test.js`、`live-json.test.js` 覆盖：合法 SPEC/registry、缺 frontmatter/章节/类型、重复 ID/ownership、链接失效、`ac-table` 兼容回归、缓存与 `file:line` 诊断。
- 验收：现有测试全绿；`probeSpecRepo` 对新格式返回 `{level,gaps,error,specs,digest,methodProfile}`；`check-docs` 不回归。

### S1：配置、预检与初始化

- `lib/live/engine.js`（`goalDraft`、`autonomyPreflight`、`openGoal`、`spec.draft`/`method.init` 模板）、`lib/live/goals.js`（契约字段 `methodProfile/methodDigest/risk`、确认卡数据）。
- `index.js` 路由/probe 响应与 i18n twin；`client/src/settings.js`/`cockpit.js` 展示与配置。
- 测试：preflight 对不合规/`shadow`/legacy 的分支；初始化草稿工单复用/幂等；`api.test.js`、`render-check.mjs` 断言；i18n `check-keys`。
- 验收：新仓库无 SPEC 时不能开 workflow 目标但能生成初始化工单；`shadow` 不阻断且投影可见；`ac-table` 仓库行为不变。

### S2：提示词、模板与结构化产物

- `prompts.js` 新增 method 段与顺序；`executor.js workerBrief`、`workflow-run.js workflowBrief` 注入；`roleReportProblemDetail`/`reviewVerdictOf` 四维 schema 解析。
- `workflow.js` 新增 `change@4`、`validation-only@2`、`converge@3`、`investigate-change@2`；`workflow-run.js` 四维评审节点逻辑与失败路由。
- `worker-tools.js` 增加 `red` 事件/工具；`readWorkerReport` 扩展；执行器持久化 Red 工件并校验 implement 输出。
- 测试：`workflow.test.js` 模板快照/digest/未知版本拒绝；`workflow-run.test.js` 结构化产物缺失/四维不全/FAIL 阻塞/回退；`worker-tools.test.js` red 校验与截断；`executor.test.js` brief 注入与 Red 校验。
- 验收：旧模板版本仍可按原行为运行；新模板节点只认结构产物，缺 UXD/DDD/四维/Red 不判成功。

### S3：内置闸门与验证台账收紧

- `lib/method/check.js` 实现 `builtin:trace` / `builtin:architecture` / `builtin:docs`；执行器按 repo method 自动并入闸门阶段；`gate-evidence.js` 保持 acResults 契约。
- `verification.js` 收紧 `validateVerification`（场景/证据类型/traceRef/evidenceRefs 形态/UAT 绑定）；`autoVerifyAcs` 新增前置条件与风险/证据类型限制。
- 测试：`verification.test.js` 反例（缺引用、人工冒充、UAT 无环境、过期 specDigest）；`gate-evidence.test.js`；method check 单测；`workflow-run.test.js` 自主验证边界（四维未过/人工/UAT/H 风险）。
- 验收：结构/追踪/架构违规能在闸门阶段 `file:line` 报错；自主推进绝不越过人工/UAT/缺证据。

### S4：投影、UI 与合规展示

- `goals.js` `project()` / `engine` 投影增加 `compliance` 与 `attention` 项；`client/src/cockpit.js`、`ticket-detail.js`、`settings.js`、`i18n.js`、`style.js` 渲染；`check-states.mjs` 增加状态/原因标记。
- 测试：`goals.test.js`/`api.test.js` 投影字段；`render-check.mjs` 合规卡、告警、旧 Host 回退、英文渲染；`check-keys.mjs`。
- 验收：确认卡/工单详情能展示 SPEC 基线、场景覆盖、Red/Green、四维评审；缺数据时按旧 Host 回退不崩。

### S5：面板自举与门禁固化

- 为 `dsh-superagent-panel` 添加 `sa-method.json`、`docs/standards/*`（若采用）、`docs/specs/registry.json` 与首个正式 SPEC（建议从 `UI-05 设置生效预览` 或 `i18n-goals-errors` 试点）；
- 将 `builtin:spec`/`builtin:trace`/`builtin:architecture`（如有基线）纳入仓库 `gates.mjs` 与 `.github/workflows/ci.yml`（与面板 `live.json` 自开发闸门同步说明于 `docs/self-development.md`）；
- 更新 `AGENTS.md`/`docs/README.md`/`docs/self-development.md` 的入口与流程说明（只引用，不复制业务契约）；
- 先 `shadow` 跑一轮真实自开发目标，再切 `enforce`，保存证据与兼容记录。
- 验收：`gates.mjs` 全部通过；面板自身新目标的 SPEC 场景/证据/评审全链路可查；旧目标历史不受影响。

---

## 11. 测试与反例清单

必须覆盖：

- **协议/解析**：未知 protocol/profile 拒绝；frontmatter 缺字段；必备章节缺失；场景表缺列/多列/重复 ID/未知证据类型；`requireKinds` 缺失；registry 与正文不一致；ownership 重复；链接失效；`ac-table` 旧格式零回归；缓存与 ref 切换。
- **契约/预检**：不合规阻断；`shadow` 告警不阻断；legacy 兼容；H 风险与 autonomy 阻断；契约含 methodDigest 且变更导致 stale；目标历史无新字段不炸。
- **节点/提示词**：缺 UXD/DDD/风险/验证计划 schema 不成功；四维评审缺维/单维 FAIL/缺场景/伪造 JSON 不通过；review 绑定候选；Red 工具 schema 校验；纯重构允许无 Red；旧模板版本 pin。
- **闸门**：trace 未覆盖/未知 ID；architecture baseline 只阻塞新增；docs 链接/changelog；gate acResults 畸形/未声明 AC/人工 AC 拒绝；method 检查失败分类不误归代码缺陷。
- **验证台账**：通过无证据引用拒绝；单测/契约缺 trace 引用拒绝；UAT 无环境/部署绑定拒绝；人工只接受 human；过期 specDigest/acDigest/target 拒绝；autonomy 不越人工/UAT/H 默认边界。
- **安全/稳定**：证据脱敏与截断；报告/工件上限；重放幂等；重启恢复；不执行非受信仓库探针代码（probe 只读文件/git，不运行仓库命令；检查命令只在闸门阶段/受信执行上下文执行）。
- **UI/API**：新投影字段、旧 Host 回退、i18n twin、无横向溢出、render-check 断言。

---

## 12. 风险、边界与未决项

| 项 | 说明/缓解 |
| --- | --- |
| 要求过重导致阻力 | 用 L/M/H 风险分级与 `shadow` 灰度；L 级不强制完整模板/Red；存量 `ac-table` 不立即改造 |
| 机器无法证明“先写测试” | Red 仅作为带 verifier 类型的声明证据 + artifact 绑定，不冒充程序证明；真实通过仍靠 trace 与 acResults |
| 非 Node/JS 生态项目 | 协议/解析/检查均为 JS 通用文件检查；测试追踪用可配置 glob/命令或闸门 `acResults`；无法程序验证时降级为 judge/人工并如实标注 |
| 仓库自定义 `sa-method.json` 不可信 | 面板只将其用于路径/规则/命令收窄；安全硬约束（人工 AC、证据绑定、未知不通过）固定在内置 Method Pack/验证代码中，不可关闭；检查命令只在受信闸门阶段运行，probe 不执行仓库脚本 |
| 文档双份维护 | 唯一 owner + 迁移按触达；旧文档标来源/替代关系；`builtin:spec`/`registry` 检查漂移 |
| 方法升级破坏运行中目标 | profile/template/specDigest 全部 pin 在契约；旧版本保留；未知版本拒绝 |
| 过度设计 | 优先扩展现有六列 AC 表、现有模板版本、现有台账字段；不新建并行流程/存储/岗位 |

未决项（实施时确认）：

1. `superagent_report_red` 是独立工具还是 `superagent_set_verify` 的 `phase:'red'` 扩展（倾向独立工具，便于 schema 与测试）。
2. `requireKinds` 对“只做文档/纯重构”SPEC 是否默认强制 H/E/INV，还是由 `risk: L` 豁免（建议：`spec-v1` 默认强制，L 级文档任务可用 `scenarios.requireKinds: []` 由 Method Pack 配置收窄需评审确认）。
3. `builtin:architecture` 的默认规则清单与 baseline 格式（可先以通用 import/目录规则实现，具体规则随首批试点项目确定）。
4. 面板自身 docs 迁移的最终路径/命名（`docs/standards`、`docs/specs/registry.json`）以及在 `docs/README.md` 的入口更新方式。
5. `method.init` 以独立目标动作还是复用 `spec.draft`（建议新动作内部复用 `spec.draft` 的工单创建/幂等/审计逻辑，减少 UI 与错误码分叉）。

---

## 13. 附录

### 13.1 示例 `sa-method.json`

```json
{
  "protocol": "sa-method/1",
  "profile": "sa-method@1",
  "specs": { "kind": "spec-v1", "dir": "docs/specs", "registry": "docs/specs/registry.json" },
  "scenarios": {
    "requireKinds": ["H", "E", "INV"],
    "testGlobs": ["lib/live/*.test.js", "scripts/render-check.mjs"]
  },
  "risk": { "highGlobs": ["lib/live/live-json.js", "lib/live/goal-access.js"], "mediumGlobs": ["lib/live/**", "client/src/**"] },
  "checks": { "spec": "builtin:spec", "trace": "builtin:trace", "architecture": "builtin:architecture", "docs": "builtin:docs" },
  "architecture": { "baseline": "docs/standards/architecture-baseline.json" },
  "evidence": { "dir": "docs/evidence" }
}
```

### 13.2 示例 SPEC 片段

```md
---
spec_id: UI-IMPACT
version: v1.0
status: Draft
ownership: ui.settings-impact
risk: M
---

## 1. 用户目标与不包含项

设置页保存前让操作者看见配置变更的生效范围；不改 Host 写入契约。

## 2. UXD 交互契约

- 入口：设置页；dirty 时显示「生效预览」面板；高风险确认块并列影响列表。
- 状态：无变化不显示；旧 Host 缺 `engine/goals` 时退化为工单负载与通用说明。
- 文案：中英双发，未知 code 回退原文；可访问性：面板非模态、键盘可达、`role=status`。

## 3. DDD 领域契约

- 上下文：配置与仓库（只读投影）；无新聚合/事务；`settingsImpactOf(group, draft, {data, goals})` 纯函数。
- 不变式：预览只读，不修改 Host 状态、契约或历史 Run。

## 4. 落位与依赖

| 端/层 | 文件 | 职责 | 依赖 | 场景 |
| --- | --- | --- | --- | --- |
| Client L4 | `client/src/settings.js` | 渲染预览与高风险确认 | `engine/status`、`engine/goals` 投影 | UI-IMPACT-H01 |

## 5. 数据/存储与迁移

不涉及持久化与迁移。

## 6. Host API / 动作契约与权限

只读消费 `GET engine/status` 与 `GET engine/goals`；不改 API。

## 7. 验收场景（TDD 输入）

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| UI-IMPACT-H01 | 设置影响预览 | 草稿改动自动执行开关且有在跑/排队工单 | 打开设置页 | 显示影响行与当前负载计数 | 单测 |
| UI-IMPACT-E01 | 旧 Host 缺 goals | `engine/goals` 不可用 | 渲染设置页 | 退化为工单负载与通用说明，无异常 | 契约 |
| UI-IMPACT-INV-001 | 预览只读 | 任意草稿修改 | 查看预览 | 不修改 Host 状态、契约或历史 Run | 契约 |
```

### 13.3 示例四维评审 JSON

```json
{
  "verdict": "pass",
  "dimensions": {
    "architecture": { "verdict": "pass", "findings": [] },
    "contract": { "verdict": "pass", "findings": [] },
    "ux": { "verdict": "pass", "findings": [] },
    "dataEffects": { "verdict": "pass", "findings": [] }
  },
  "scenarios": ["UI-IMPACT-H01", "UI-IMPACT-E01", "UI-IMPACT-INV-001"],
  "evidenceRefs": ["node-review-1-<digest>.md", "gate:method-spec"]
}
```

### 13.4 现有模块索引（实施定位）

| 模块 | 当前职责 / 改造点 |
| --- | --- |
| `lib/live/specs.js` | AC 表解析与仓库探测；新增 SPEC frontmatter/registry/合规报告 |
| `lib/live/verification.js` | 契约构造、验证记录校验、AC 求值；收紧证据类型与 trace 要求 |
| `lib/live/gate-evidence.js` | `parseGateAcResults`、工件与程序证据写入 |
| `lib/live/workflow.js` | 版本化模板、节点定义、输入 digest；新增 v4 模板 |
| `lib/live/workflow-run.js` | 节点推进、`workflowBrief`、评审/验证/自主推进 |
| `lib/live/workflow-store.js` | 台账原子写、记录、锁与回执 |
| `lib/live/worker-tools.js` | worker 报告工具与 jsonl 事件；新增 red 事件 |
| `lib/live/prompts.js` | 提示词段落顺序；新增 method 段 |
| `lib/live/executor.js` | `workerBrief`/执行/闸门；注入方法段与 method 闸门 |
| `lib/live/goals.js` / `engine.js` | 目标契约、预检、`spec.draft`、动作与投影 |
| `lib/live/repos.js` / `live-json.js` | 仓库配置与归一化、快照；新增 method 配置 |
| `lib/live/evidence.js` | 脱敏、有界交付证据 |
| `lib/method/*` | 新增：方法 profile、内置检查器、schema 校验 |
| `client/src/*` | 驾驶舱/工单/设置投影与合规展示；i18n twin |
| `scripts/gates.mjs` / `ci.yml` | 本地与 CI 同源闸门；S5 纳入方法检查 |
| `docs/specs/use-cases/*` | 现有试点规格与 ac-table 兼容样本 |
| `docs/reference/*` | 现有目标/工作流/接单兼容契约；迁移为 spec-v1 时保留历史引用 |
