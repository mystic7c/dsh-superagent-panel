---
type: feat
title: 支持全局与仓库级 method 配置归一化、保存校验与生效投影
---
背景：UC-METHOD-CONFIG 要求 `live.json` 支持全局 `method:{profile,mode}` 与 `repo.method` 覆盖（profile、paths、checks、risk、mode），并在保存与读取期保持硬约束与失败关闭语义。

修改点：新增 `validateMethodOverride` / `resolveEffectiveMethod` 与共享相对路径校验；`config.js`、`repos.js` 按「系统硬约束 > repo.method > 全局 method > 内置默认」归一化并投影 `method.profile/mode`，保留非法全局/仓库 method 供 probe fail-closed 报错；`live-json.js` 对全局与仓库方法补丁做白名单与路径校验、归一化 `specs.dir`/`path`，拒绝 `ac-table` 携带 `method.paths.registry` 及同一请求内显式给出的 `specs` 与 `method.paths` 冲突（已持久化的归一化路径不算显式请求冲突），保存继续走写前快照与历史 diff；`specs.js` 的 ac-table/spec-v1 探测消费 `effectiveMethod.specs`，方法配置非法时输出“方法配置非法”；`method/check.js` 的方法参数强制硬约束。保持缺省 `specs.kind='ac-table'` 兼容。

验证：`node --test lib/live/method-config.test.js` 9/9；`node --test lib/live/*.test.js` 2039/2039、`node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node scripts/render-check.mjs`、`node --test scripts/release.test.mjs` 12/12 均通过。
