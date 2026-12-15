---
type: feat
title: 目标投影的下一步与需要你原因双语化（稳定 code twin）
---
背景：驾驶舱的目标下一步与「需要你」原因只由 Host 下发中文字符串，英文界面在任务详情、目标表紧凑态与人工 AC 空态仍显示中文；UI-04 要求 Host 生成的句子跟随当前界面语言且不按中文猜译。

修改点：
- `lib/live/goals.js`：`project()` 在保留 `nextAction` / `needsHumanReason` 中文原文的同时新增 `nextActionI18n` / `needsHumanReasonI18n`（`{code, values}`），覆盖完成/收口、停止、排队、仓库缺失、工作流等待节点（按 `taskRole` 细分）、规格缺失/解析失败/自举、限额、AC 范围缺失、规格漂移、人工 AC 待确认、等部署、无工单、AC 未知、等验收与默认轮次；values 只含数据；`needsHuman` / `needsHumanKind` 口径不变。
- `client/src/i18n.js`：`reason` 组新增 51 条 `goals.next.*` / `goals.reason.*` 中英词条（占位符与 Host values 键一致）。
- `client/src/cockpit.js`：`needsReasonText` / `nextActionText` 使用 `codedText` 消费 twin；覆盖目标表紧凑态下一步、目标工作区下一步/横幅/停止说明、人工 AC 空态与通用待办项；未知 code 或无 twin 回退 Host 原文；重建 `client/index.js` 与 source map。
- `lib/live/goals-i18n.test.js` 与 `scripts/render-check.mjs` 新增原文/twin 并存、英文切换与未知 code 回退断言；`docs/pages.md`、`docs/plans/ui/implementation.md` 同步。

验证：
- `node --test lib/live/*.test.js`：1953/1953 通过（含新增 `goals-i18n.test.js` 10 项）；`node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/render-check.mjs`：657 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs` 通过（1528 literal / 1116 shared / 2179 page-local / 554 Host reason codes；636 静态 twin 出现、2 dynamic code 边界、0 dynamic values）。
- `node scripts/gates.mjs`：14/14 通过（236.2 秒）；隔离实例真实浏览器核实英文目标工作区下一步与横幅无中文残留。
