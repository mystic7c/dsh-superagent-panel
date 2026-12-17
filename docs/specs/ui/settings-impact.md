---
spec_id: UI-IMPACT
version: v1.0
status: Draft
ownership: ui.settings-impact
risk: M
supersedes: []
related: []
---

# 设置生效预览（UI-05 试点）

## 1. 用户目标与不包含项

让操作者在保存设置前看清草稿改动的生效范围与当前负载，减少对既有目标、在跑工单和通知的误判。
不包含项：不改变 Host 写入契约，不新增设置项，不修改执行中 Run 的后端快照。

## 2. UXD 交互契约

- 入口：设置页存在未保存改动（dirty）时显示「生效预览」；未改动时不渲染，保存按钮保持原有状态。
- 内容：汇总当前负载计数与保留对象（既有目标/WIP、在跑 Run 的后端快照、待确认通知），与高风险确认块并列，不阻断表单操作。
- 文案：沿用中英双语文案与既有 `reason.<code>` 回退口径；面板非模态，键盘可达，状态区域带可读语义。
- 降级：旧 Host 缺少 `engine/goals` 数据或返回空数据时，退化为工单负载与通用说明，不抛异常。

## 3. DDD 领域契约

- 只读投影：由设置草稿与 `engine/status`、`engine/goals` 数据计算影响行；不新建聚合、事务或持久化。
- 不变式：预览只读，不修改 Host 状态、配置契约、目标或历史 Run；草稿与已保存值一致时不展示预览。

## 4. 落位与依赖（Host/Client 分层）

| 端/层 | 文件 | 职责 | 依赖 | 场景 |
| --- | --- | --- | --- | --- |
| Client L4 | `client/src/settings.js` | 渲染生效预览与高风险确认块 | `engine/status`、`engine/goals` 只读投影 | UI-IMPACT-H01 |
| Client i18n | `client/src/i18n.js` | 中英双语文案与未知 code 回退 | 设置页渲染 | UI-IMPACT-H02 |

## 5. 数据/存储与迁移

不涉及持久化与迁移；预览数据只在设置页渲染时按当前投影计算。

## 6. Host API / 动作契约与权限

只读消费现有 `GET engine/status` 与 `GET engine/goals`；不改 Host API、路由、权限或动作契约。
缺少 `engine/goals` 时按旧 Host 回退路径处理。

## 7. 验收场景（TDD 输入）

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| UI-IMPACT-H01 | 影响预览汇总当前负载与保留对象 | 草稿改动执行器开关、自动执行或暂停项且存在在跑/排队工单与目标 | 保存前打开设置页 | 显示影响行与当前负载计数，并提示既有目标/WIP 保留 | 单测 |
| UI-IMPACT-H02 | Worker/通知改动展示对应影响 | 草稿改动 Worker 路由/模型或通知配置 | 保存前打开设置页 | 列出在跑 Run 保留后端快照与待确认通知数 | 单测 |
| UI-IMPACT-H03 | 真实设置页确认文案与位置 | 设置页存在未保存改动 | 人工核对生效预览的文案、位置与高风险确认块 | 文案准确、位置可读、与高风险确认块并列，无阻断误解 | 人工 |
| UI-IMPACT-E01 | 旧 Host 缺 goals 数据退化 | `engine/goals` 不可用或返回空数据 | 渲染 dirty 设置页 | 退化为工单负载与通用说明，不抛异常 | 契约 |
| UI-IMPACT-E02 | 未改动草稿不显示预览 | 设置页草稿与已保存值一致 | 打开设置页 | 不渲染生效预览，保存按钮保持原有状态 | 单测 |
| UI-IMPACT-INV-001 | 预览只读 | 任意草稿修改或页面交互 | 查看并切换预览 | 不修改 Host 状态、配置契约、目标或历史 Run | 契约 |

## 8. 验证计划与证据索引

- 单测与契约场景覆盖由 `lib/live/method-bootstrap.test.js` 引用场景 ID，并通过 `builtin:trace` 校验；
  客户端渲染断言按实际实现落在 `scripts/render-check.mjs`。
- 人工场景 UI-IMPACT-H03 需在真实设置页核对后记录于 `docs/evidence/` 或工单验收活动，当前状态为 Draft，不宣称已完成。
- 本 SPEC 的结构与 registry 一致性由 `node scripts/check-method.mjs` 校验。

## 9. 未决项与影响

- 真实设置页的人工核对尚未执行，待后续 UI-05 实现与验证补齐。
- 当前 `sa-method.json` 的 `specs.dir` 为 `docs/specs/ui`，后续新增其他领域 SPEC 时需同步调整目录与 registry。

## 10. 变更记录

- v1.0：建立首个正式 spec-v1 SPEC 与 UI-IMPACT 场景基线（Draft）。
