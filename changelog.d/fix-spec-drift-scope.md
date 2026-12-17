---
type: fix
title: 规格漂移只比较契约冻结的 AC，无关新增规格文件不再让历史验收失效
---
背景：规格摘要按整个 use-cases 目录计算。目标自己合入一个新增 UC 文件后，已完成目标的契约摘要与最新探测不一致，
所有验证记录被判为「规格已变，待确认」，完成条件也从已达成退回未达成。

修改点：`lib/live/goals.js` 的漂移判定改为只比较契约冻结的 AC 定义（摘要、证据类型、场景类型）；契约外新增文件或 AC
不再触发漂移。确认契约时，若冻结 AC 未变则保留原 specDigest 与修订号，旧记录继续有效；真正修改范围内 AC 时仍判漂移并重建摘要。

验证：`node --test lib/live/*.test.js`（Host 2181/2181），`node --test scripts/release.test.mjs` 12/12，
`npm run check:js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs` 通过；新增回归测试覆盖新增无关 UC 不漂移、旧记录保持通过、范围内 AC 修改仍漂移。
