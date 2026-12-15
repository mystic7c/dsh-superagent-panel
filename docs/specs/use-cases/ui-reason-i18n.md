# UI 原因文案双语补全规格

## 背景

面板中仍有部分原因与摘要在英文界面下只显示中文原文：`lib/live/workflow-run.js` 的剩余 reason/summary、
`lib/live/executor.js` 的交付与闸门持有文案、`lib/live/engine.js` 的投递错误。范围与
`docs/plans/ui/implementation.md` 未完成项第 6 条一致；沿用 `<field>I18n` 字段与 `client/src/i18n.js` 的
`reason.*` 约定。

## UC-UI-REASON 原因文案双语补全

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-UI-REASON-01 | 工作流原因与摘要双语 | `workflow-run` 产生原因或摘要 | 以中文或英文打开目标与工单详情 | 已知原因与摘要按当前语言显示对应文案；未知 code 或没有 code 时回退原文，不出现空文案 | 单测 |
| AC-UI-REASON-02 | 执行器与投递错误双语 | `executor` 交付/闸门持有文案或 `engine` 投递错误 | 切换界面语言后读取工单或目标 | 剩余原因家族补齐双语 code，中英文均可读；缺失 code 时保留原中文，未知 code 回退原文 | 单测 |
| AC-UI-REASON-03 | 双语键覆盖与渲染回归 | 新增原因与摘要文案键后 | 运行 key 检查与 jsdom 渲染回归 | `node scripts/check-keys.mjs` 中英文 key 覆盖通过；渲染断言覆盖切换语言后的原因文案 | 单测 |
