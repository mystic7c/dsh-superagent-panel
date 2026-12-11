# 面板 UI 重新设计（进行中）

2026-12-11 起，用户对面板做一次整体重新设计。四个页签不是必须的（可合并 / 可重构信息架构），当前按页推进。

## 已锁定的方向

- 用户从决策卡里锁定了 **Linear 式问题台**（方向草图 `.impeccable/mocks/decision/c-issues.html`）：
  整宽目标表 + 右侧详情抽屉，`需要你` 在筛选 chips 上带计数。
- 产品侧约束见根目录 `PRODUCT.md`（结论 / 下一步优先、四页职能、静态灰平面、8 栅格、克制语义色）。
- **实现即设计契约**：`client/src/cockpit.js` + `client/src/style.js` 里已落地的世界——字号 11/13/20/30，
  颜色优先 `--dsw-alias-*` 语义 token，语义色只留绿/琥珀/红（状态点不发光），间距走 8，行高 40，表头 10px 小写
  等宽，标题等宽字重 600，容器查询断点 980 / 720，抽屉 372–480px。

## 已经做完

- 驾驶舱：窄栏卡片 → 目标表（全部/进行中/需要你/已停止 chips 带计数、六列、`通过/总数 AC`）+ 常驻详情抽屉
  （× / Esc 收起，窄屏列收起）。commit `3e55ba2`，分支 `feature/ui-redesign`，PR #172（base `develop`）。
- `docs/pages.md` 驾驶舱小节已同步；`changelog.d/cockpit-issues-table.md` 记录了片段。

## 还没做

- 流水（`client/src/flow.js`）、成员（`client/src/members.js`）、设置（`client/src/settings.js`）仍是旧样式。
- 四页是否保留、是否合并，用户未定；动手前先问。
- `DESIGN.md` / `.impeccable/design.json` 仍是旧窄栏世界：等新世界在各页定稿后，按 impeccable 的 finish → documenter
  流程重写，不在中途手改。

## 新会话怎么接着做

1. 读本文件、`PRODUCT.md`、`AGENTS.md`，再看 `client/src/cockpit.js` 与 `client/src/style.js` 当作既有世界。
2. 用 impeccable 的 operate / refine，`surface` 指向要改的那页（如 `client/src/flow.js`）；sketch 可参考
   `.impeccable/mocks/decision/` 里同世界的 c-* 草图，**不重新选方向**。
3. 改完跑闸门：`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run types`、
   `npm run check:js`、`node --test lib/live/*.test.js`、`node --test scripts/release.test.mjs`、
   `node scripts/render-check.mjs`；补 `changelog.d/` 碎片，不升版本。
4. 交付照 `AGENTS.md`：交付分支 + PR（auto-pr），不直推 `develop`/`main`。
