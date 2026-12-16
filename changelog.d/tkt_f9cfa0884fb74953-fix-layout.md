---
type: fix
title: 布局、队列抽屉、输入焦点与 toast 修复（UC-FIX-LAYOUT）
---
背景：使用问题记录指出六项界面问题：目标标题被三个操作按钮挤压（01）；顶部队列抽屉会导航回驾驶舱并丢失原页面与目标（06）；输入框与 Select 聚焦出现双层轮廓（07）；工单抽屉吸顶标签栏上方露出滚动内容且分区跳转偏移未计入标签栏高度（09）；执行队列顶部执行器区块冗余并保留手工建单入口（16）；检查 toast 在深色主题下深底深字且文案含内部术语（19）。

修改点：
- `client/src/cockpit.js`、`client/src/style.js`：目标标题独占一行、三个操作按钮另起一行并允许换行；工单抽屉顶部间距移到首内容并在抽屉内按标签栏实际高度计算跳转偏移。
- `client/src/shell.js`、`client/src/cockpit.js`：队列抽屉提升为壳层浮层，顶栏按钮只切换开关不导航；跨 tab 与旧 `execution` 深链仍可打开，关闭仅清理 `queue` 参数；接入焦点陷阱、Esc/遮罩关闭、焦点归还与背景 `inert`/`aria-hidden`；导航到工单时焦点交给目标页。
- `client/src/controls.js`、`client/src/prototype-css.js`、`client/src/style.js`：Input/Select 移除原型控件类并统一由包装层绘制唯一焦点轮廓。
- `client/src/execution.js`、`client/src/live-ui.js`：删除队列顶部重复执行器区块、负载条、最近执行行与手工建单入口；刷新/暂停恢复并入筛选工具栏，保留自动化条与阶段计数。
- `client/src/style.js`、`client/src/prototype-css.js`、i18n：toast 收敛为单一高对比 token 规则并改用用户可理解文案；检查按钮保留进行中/完成状态。
- `scripts/render-check.mjs`、`scripts/proto-parity.mjs`：更新并新增上述行为与样式断言。

验证：`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`npm run types`、`node --test lib/live/*.test.js`（2121/2121）、`node --test scripts/release.test.mjs`（12/12）、`node scripts/check-method.mjs`、`node scripts/check-docs.mjs`、`node scripts/render-check.mjs`（735 断言通过、0 失败、1 跳过）、`node scripts/isolated-verify.mjs`（独立实例 + 无头 Chrome 通过，0 控制台错误）。
