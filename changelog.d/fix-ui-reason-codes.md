---
type: fix
title: Host 原因/摘要下发稳定 code，英文界面按 code 翻译
---
背景：英文界面里 AC 行、工作流节点行和台账读问题仍原样显示中文（`没有验证记录`、`AC 验证还没有收口（incomplete）`、`确认被测版本 …`）。客户端只能翻译字典键，Host 投影只给了中文字面量；按中文字符串在客户端猜含义既不可靠也会在改文案时静默失效。

修改点：Host 在保留原文字段的前提下附加 `{code, values}` 的可本地化副本（`verification.js` 的 AC 原因、`workflow-run.js` 的节点原因/摘要、`goals.js` 的台账读问题），共 19 条 code，字符串契约不变、老客户端不受影响。客户端 `client/src/i18n.js` 新增 `codedText(t, text, i18n)`：字典命中按 code 渲染，否则回退原文；`cockpit.js` 的人工 AC 行、台账行、节点摘要/原因、读问题四处改用它。字典新增 `reason.*` 19 条中英双语。工作流程序其余 `reason:`/`summary:`、交付持有与投递错误仍只有原文，记在 `docs/plans/ui/implementation.md` 未完成第 6 条，沿用同一约定补。

验证：`lib/live/verification.test.js`（14/14）断言每类 AC code 与中文原文并存；`lib/live/workflow-run.test.js`（73/73）断言 `workflow.ac-open` 与 `candidate-confirmed` 被持久化；`lib/live/goals.test.js`（137/137）断言读盘错误无 code、计数式读问题带 `ledger.unreadable`；`scripts/render-check.mjs` 新增 4 条英文渲染/占位符/回退断言。完整本地 gates 14/14（216.3 秒）。隔离实例英文界面实测：台账显示 `Candidate confirmed: candidate-ui-1213-final`、`AC verification has not settled (incomplete)`、4 条 `No verification record`，截图在 `verification/ui-ux-2026-12-14/reason-codes-en-ledger.png`。
