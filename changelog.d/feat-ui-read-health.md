---
type: feat
title: 目标工作区区分读取时间与最近有效推进，读取失败显式可见
---
背景：目标工作区只有「最后活动」和顶栏的「数据更新于」，用户看不出「面板多久没读到新东西」与「引擎多久没推进」的差别；`engine/status` 读取失败时失败信息只藏在顶栏 `title` 里，缓存数据看起来仍像最新的。

修改点：`client/src/shell.js` 的 `GlobalStatus` 在读取失败且仍有缓存时把顶栏改成 `读取失败 · 最后可信 HH:mm`（英文 `Read failed · last trusted`），保留「刷新状态」按钮与缓存内容。`client/src/cockpit.js` 的 `GoalSheet` 新增「读取于 HH:mm」，只在 `GET engine/goals` 返回新文档对象时前进（轮询心搏不算推进），与 Host 的 `lastActivityAt` 同行分列；目标签名（state、phase、lastActivityAt、progress、工单状态与节点）变化时显示 `状态已更新 · 刚刚`（`role=status` 常驻 live region，8 秒自清，切换目标不提示），不逐帧演出。中英字典同步，构建产物 `client/index.js` 重新生成。

验证：`scripts/render-check.mjs` 新增三条断言——失败顶栏文案与重试按钮、真实变更后出现「状态已更新」、目标行同时有「读取于」与「最后活动」。隔离实例（`DSH_HOME=/tmp/dsh-en-home`，状态 `/tmp/dsh-ui03-1214/state`，样本 G-000001）真实浏览器核实：中文 `读取于 11:48` / `状态已更新 · 刚刚`，英文 `Read 11:42` / `Updated · just now`；CDP 拦截 `*engine/status*` 等一个 30s 轮询后，中文 `读取失败 · 最后可信 11:49`、英文 `Read failed · last trusted 11:43`，两条都保留「刷新状态」且 `tabIndex=0`；390px 下 `scrollWidth == innerWidth == 390`，`prefers-reduced-motion: reduce` 下提示为静态文本。证据在 `verification/ui-ux-2026-12-14/stage03-*` 与 `stage03-live-evidence.json`（gitignore）。
