---
type: fix
title: 设置 → 运行 底部只读信息（闸门 / 仓库 / 工作树根目录）不再显示
---
背景：设置 → 运行 底部用 `KeyValues` 重复展示了闸门、仓库与工作树根目录，这些不是运行开关，不应出现在该分组里。

修改点：`client/src/settings.js` 的 `renderRun` 删除 `rows` 与 `<KeyValues rows={rows} />`；重建 `client/index.js` 与 source map。`render-check.mjs` 补充断言，确认运行分组不再出现这三行只读信息。

验证：`node scripts/render-check.mjs` 759/759（1 skipped）；其余最低检查（构建产物、key 覆盖、`check:js`）通过。
