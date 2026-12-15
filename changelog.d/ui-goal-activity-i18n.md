---
type: feat
title: 目标活动台账双语 twin（群内动态按当前语言渲染）
---
背景：目标工作区的群内动态直接显示 Host 写入的中文活动文本，英文界面仍出现「目标已创建」「工单已关联」等中文；UI-04 要求程序生成的 Host 句子跟随界面语言且未知 code 回退原文。

修改点：
- `lib/live/goals.js`：`addActivity` 接受并持久化 `textI18n`（仅 `{code, values?}` 对象，非法值丢弃但保留原文）；打开/排队/手动开始/停止（默认备注才有 twin，自定义备注保留原文）/规格就绪与合入/规格变化/解阻/限额/关联工单/验收/完成/自动开始等直接写入活动都带稳定 code；`project()` 的 `activity` 投影透出 `textI18n`。
- `lib/live/engine.js`：`spec.ask`/`spec.nudge` 节流与已发记录、起草工单、请求停止子工单、群内「收到」确认写入 `textI18n`。
- `client/src/cockpit.js` + `client/src/i18n.js`：`ActivityBlock` 用 `codedText` 渲染，新增 26 条 `goals.activity.*` 中英词条；重建 `client/index.js` 与 source map。
- `lib/live/goals-i18n.test.js` 与 `scripts/render-check.mjs` 增加活动持久化、非法 twin 丢弃、默认/自定义停止备注、中英与未知 code 回退断言；`docs/pages.md`、`docs/plans/ui/implementation.md` 同步。

验证：
- `node --test lib/live/*.test.js`：1955/1955 通过（含 `goals-i18n.test.js` 12 项）；`node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/render-check.mjs`：657 项通过、1 项既有跳过、0 失败；`node scripts/check-keys.mjs` 通过（1528 literal / 1142 shared / 2179 page-local / 580 Host reason codes；662 静态 twin 出现、2 dynamic code 边界、0 dynamic values）。
- `node scripts/gates.mjs`：14/14 通过（236.3 秒）；隔离英文实例真实浏览器核实新写入的活动条目显示英文，历史无 twin 与人工纠偏原文回退显示中文。
