---
type: feat
title: 方法初始化入口与 probe 合规报告（UC-METHOD-INIT）
---
背景：方法包（sa-method.json、标准/模板/规格注册表、用例规格骨架）需要一个人人可点的初始化入口，仓库探测也需要返回方法合规报告，供自举目标建单与确认卡/仓库卡展示（docs/plans/methodology-implementation.md §7.7/§9，S1）。

修改点：
- `lib/live/engine.js`：新增目标动作 `method.init`，复用 `spec.draft` 的创建/幂等复用/范围修订/审计/自动派发路径；生成的初始化草稿工单正文含有效生效配置的 `sa-method.json`（`checks` 为 spec/trace/architecture/docs 映射、风险 glob 完整）、`docs/standards`（含架构基线占位）、`docs/templates`、`docs/specs/registry.json`、用例规格骨架（frontmatter、十个章节、六列 AC 表与有效编号规则、requireKinds/证据类型）及现有 AC 缺口，并记录 enforce/shadow 模式与后果；`spec.draft` 在 spec-v1 下同样升级为 Method Pack 初始化模板，legacy ac-table 保持旧指令；`probeRepo` 响应新增 `method` 合规报告并相对化错误路径；`goalDraft` 方法字段补 `specKind/probeLevel/gaps/checks`；新增活动 twin `engine.activity.method-init-ticket`、`engine.activity.method-init-revised`。
- `lib/live/goals.js`：bootstrap 目标动作列表加入 `method.init`。
- `client/src/cockpit.js`、`client/src/settings.js`、`client/src/i18n.js`、`client/index.js`：自举页新增「方法初始化」按钮，确认卡展示 digest 方法摘要，仓库探测与目标探测展示方法合规摘要，补齐中英词条并重建客户端产物。
- `lib/live/method-init.test.js`、`lib/live/api.test.js`、`lib/live/engine-goals.test.js`、`scripts/render-check.mjs`：补充初始化正文/幂等/修订/probe 报告/错误 twin、HTTP 动作与 probe 路由、按钮与卡片/探测渲染断言。
- `docs/reference/goal-contract.md`：补充 `method.init` 与 probe `method` 字段兼容说明。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js`、`node --test lib/store.test.js lib/live/*.test.js`、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs`（SKIPPED 1 既有跳过）。
