# changelog.d — 变更碎片

每个改动新增一个 `<slug>.md`（建议 `<ticketId>-<slug>.md`），**不要**改 `package.json` 的版本，也**不要**改
`CHANGELOG.md`。发布时 `node scripts/release.mjs` 把全部碎片聚合成一个新的 CHANGELOG 节，并按最高类型定版：

| type | 版本提升 |
| --- | --- |
| `breaking` | major |
| `feat` | minor |
| `fix` / `perf` / `docs` / `chore` | patch |

格式：

```md
---
type: feat
title: 一句话标题（会成为 CHANGELOG 的 ### 小节）
---
背景：为什么要改

修改点：改了哪些文件与行为

验证：跑过的命令与数字（Host x/x、gates n/n 等）
```

- 一个碎片只写一个改动；正文沿用 CHANGELOG 的写法（背景 / 修改点 / 验证）。
- 文件名必须唯一：并行分支各写各的，合并时不会在版本号或 CHANGELOG 顶部冲突。
- `scripts/check-docs.mjs` 会校验 type / title / 正文；`release/*` 分支上不允许残留碎片。
- 发布流程见 `docs/delivery.md`。本文件不会被当成碎片。
