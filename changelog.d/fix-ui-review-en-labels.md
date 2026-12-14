---
type: fix
title: 英文界面人工 AC 行按钮改用动作词
---
背景：英文界面的人工 AC 行把结论词当按钮文案（小写 `passed` / `failed`），与同屏其它按钮的动作式文案（`Confirm candidate`、`Retry node`、`Record and confirm`）不一致；而 `ck.action.passed` 同时还被「{ac} reads as {result}」句式使用，改一处会破坏另一处。

修改点：`client/src/cockpit.js` 拆字典键——`ck.action.passed` / `ck.action.failed` 改为 `Pass` / `Fail` 供按钮，新增 `ck.confirm.result.passed` / `ck.confirm.result.failed` 保留句式所需的 `passed` / `failed`，句式的插值改读新键。重新构建 `client/index.js`。

验证：隔离实例（独立 `DSH_HOME` + `DSH_SUPERAGENT_STATE_DIR`）英文界面实测：行按钮为 `Pass` / `Fail`，弹窗句式仍为「AC-ORD-005 reads as passed.」；1500px 与 390px 两档截图与字段记录在 `verification/ui-ux-2026-12-14/`。完整本地 gates 14/14（215.6 秒）、Host 1811/1811、发布工具 12/12，渲染夹具跳过 2 项 UAT。
