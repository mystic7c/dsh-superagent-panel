---
type: fix
title: 驾驶舱目标工作区布局与完成态交互打磨
---
背景：驾驶舱进入目标工作区后，整页滚动导致列表与详情各自出现滚动条和横向溢出，底部输入区被挤成原型的左右分栏而留出大片空白；目标列表只按 Host 返回顺序展示，已停止/已完成目标标题栏仍挂着复用的主操作，关闭按钮与「全部目标」返回重复。

修改点：
- `client/src/cockpit.js`：目标表按 `createdAt` 倒序（缺失时退回最近活动，兼容秒/毫秒与 ISO），并补上完成态说明与复用入口；复用按钮从标题栏移到已停止/已完成状态区；移除标题栏重复关闭按钮；工作区返回导航移出详情滚动区。
- `client/src/shell.js` / `client/src/style.js`：工作区让共享滚动器交给左侧列表与右侧详情各自滚动，工作区填满可视高度、无横向溢出；窄宽度下目标列表单列筛选与滚动。
- `lib/live/goals.js`：目标投影透出 `createdAt`。
- 重新构建 `client/index.js` 与 source map。
- `scripts/render-check.mjs`：补充创建时间排序、工作区独立滚动/无横向溢出、已停止与已完成复用入口、标题栏关闭按钮移除等断言。

验证：
- `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、`npm run check:js` 全通过。
- `node --test lib/live/*.test.js`：1937/1937 通过。
- `node --test scripts/release.test.mjs`：12/12 通过。
- `node scripts/render-check.mjs`：649 项通过，1 项跳过（既有 UAT 仓库卡片场景），0 失败。
- 独立实例浏览器实测：1280/1024/900/700 宽度工作区无横向滚动，列表与详情各自纵向滚动；目标按创建时间倒序，已停止/已完成目标仅在状态区提供复用。
