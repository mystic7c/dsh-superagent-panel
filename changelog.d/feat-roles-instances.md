---
type: feat
title: 岗位定义（版本化）与 Agent 实例实体及成员页界面
---
背景：产品设计 §2.3–2.5 要求把「岗位定义@版本」与「Agent 实例」从旧 Bot/Run 模型中独立出来；当前成员页只有旧 Bot 与会话，没有不可变岗位版本、草案/停用/移除影响、同岗多实例、实例任务/Run/交接卡与有效执行说明。

修改点：新增 `lib/live/roles.js` 持久化岗位与实例（`<stateDir>/roles.json`，原子写入、坏文件拒绝覆盖）：内置协调/调查/审阅只读岗位；自定义岗位版本不可变、草案/发布/冲突检测、32 个启用上限与草案上限、重复/相似岗位提示、停用/启用/移除影响与 `legacy-bot` 导入；Agent 实例固定岗位版本与作用域、冻结有效执行说明、多家同岗实例、任务/Run 关联、身份时间线、退出与替换交接（含跨岗位改派）。`lib/live/engine.js` 新增实例视图、目标/工单作用域校验与只读 Run 富化；`index.js` 新增 `engine/roles`、`engine/role/:id/*`、`engine/instances`、`engine/instance/:id/*` 路由；`client/src/roles.js` 新增岗位库与实例两套成员界面、编辑/预览/版本/停用影响/新建实例/添加任务/有效执行说明/替换交接交互；`client/src/members.js` 成员页改为实例/岗位库/旧 Bot/会话四个子页签（默认实例）；`client/src/live-model.js` 增动作；`client/src/i18n.js` 补 `roles.*` 错误词条；`client/src/style.js` 新增布局样式；重建客户端产物并补单测/渲染断言与文档。

验证：`node --test lib/live/*.test.js` 1990/1990（含新增 `lib/live/roles.test.js` 13 项与 API 路由测试）；`node --test scripts/release.test.mjs` 12/12；`node scripts/render-check.mjs` 677 项通过、1 项既有跳过、0 失败（含岗位库列表/草案/编辑差异预览/版本发布/停用影响确认与实例有效执行说明/任务添加断言）；`node scripts/check-keys.mjs`（1691 literal / 1182 shared / 2389 page-local / 620 Host reason codes）；`node --check index.js`、`npm run types`、`npm run check:js`、`node scripts/build-client.mjs --check` 通过；`node scripts/isolated-verify.mjs` PASS（Chrome headless，console 0 错误）；`node scripts/gates.mjs` 14/14 通过（243.0 秒）。
