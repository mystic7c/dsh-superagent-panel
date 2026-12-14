---
type: fix
title: 多卡同时换组时改为原地淡入，飞行副本不再互相遮挡状态文字
---
背景：独立动效审阅发现，同一帧内两张以上工单卡片同时换位时，过渡层的飞行副本会交叉，
短暂遮住彼此的状态文字，UI-02 因此没有拿到 ship 结论。分组批量切换（按阶段 ↔ 按成员）
必然触发多卡同帧移动，是这条路径的主要入口。

修改点：`client/src/board-motion.js` 先收集本帧的移动，只有一张卡片移动时仍走原有的
650ms 可中断飞行；两张以上同时移动时不再生成飞行副本，改为在各自新位置做 160ms 原地淡入
（`opacity 0 → 1`），淡入随 reset、reduced-motion、卸载一起取消。`docs/ui-redesign.md`
动效表和 `docs/plans/ui/implementation.md` 同步记录降级条件。

验证：`node --test lib/live/board-motion.test.js` 2/2，新增用例断言两张同时移动只产生淡入、
不出现 `.sa-board-flight-layer`，单卡仍产生 `translate` 飞行并在卸载时取消；完整 gates 见
交接记录。隔离实例真实浏览器复核：3 张卡换组只发 3 个 160ms opacity 动画，零飞行副本与零过渡层，55ms 时三张卡同在 0.46 不透明度、各在自身泳道。
