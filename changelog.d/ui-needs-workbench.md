---
type: feat
title: 驾驶舱「需要你」工作台：目标与工单待办按目标分项展示并直达处理位置
---
背景：产品设计 §4.1.1/§4.4/§4.5 与 UI 规格 P1 要求「需要你」优先展示具体事项、所属目标、阻塞范围与可做动作；原先驾驶舱只有目标级筛选，工单 blocking 待办只藏在顶栏计数里。

修改点：
- `lib/live/goals.js`：`project()` 新增只读 `attention` 数组，按稳定 id 展开 `needsHumanKind` 已决定的人工 AC、等待人的工作流节点、验证台账读问题、规格缺口/漂移、仓库缺失、限额、停止与未知原因兜底；工作流节点投影补 `updatedAt`；`needsHuman`/`needsHumanKind` 算法不变。
- `lib/live/engine.js`：`deriveInboxItems` 为带 `goalId` 的工单在 `refs` 里透出 `goalId`，供驾驶舱按目标归组。
- `client/src/cockpit.js` + `style.js`：目标表上方新增「需要你处理」待办板，按目标分组展示阻塞范围、候选/修订、AC/工单与等待时间；点击 AC/节点类待办进入目标工作区并聚焦对应行，点击工单类待办打开工单抽屉；`inbox` 读取失败给出提示与重试；旧 Host 无 `attention` 时用 `needsHumanKind` 回退；中英字典与 390px 响应式样式同步；重建 `client/index.js` 与 source map。
- `docs/pages.md`、`docs/plans/ui/implementation.md` 同步页面说明与 UI 实施记录；`lib/live/goals-attention.test.js`、`lib/live/api.test.js` 与 `scripts/render-check.mjs` 新增对应断言。

验证：
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`（1528 literal / 2179 page-local / 503 Host reason codes）、`npm run types`、`npm run check:js` 通过。
- `node --test lib/live/*.test.js`：1943/1943 通过（含新增 `goals-attention.test.js` 5 项与 inbox goalId 用例）；`node --test scripts/release.test.mjs` 12/12 通过。
- `node scripts/render-check.mjs`：654 项通过、1 项既有跳过、0 失败（含待办板分组/点击聚焦/旧 Host 回退/英文标签断言）。
