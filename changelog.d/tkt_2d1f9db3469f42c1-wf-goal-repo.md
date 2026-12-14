---
type: fix
title: 工作流派单继承目标仓库并按所选仓库取分支元数据
---
背景：目标仓库字段保存在 `goal.repo`，但工作流派单只传了旧字段 `goal.repoId`，当 `repoId` 为空时会回退到默认仓库或第一个仓库，绕过目标显式选择的仓库；同时 `buildRecords` 把工单的 `baseBranch` / `targetBranch` 写成顶层旧配置，而不是所选仓库配置。

修改点：`lib/live/workflow-run.js` 派单改为 `repoId: goal.repo ?? goal.repoId`（`goal.repo` 优先，缺失才读旧字段，显式未知或停用仓库仍由 `injectTicket` 拒绝且不落到其他仓库）；`lib/live/eval.js` 的 `buildRecords` 通过 `repoOf(config, candidate.repoId)` 取所选仓库的 `baseBranch` 与 `gitlab.targetBranch`，缺失 `repoId` 的旧入口沿用默认仓库配置；补齐工作流派单与工单构建测试。

验证：`node --test lib/live/workflow-run.test.js lib/live/eval.test.js`（101/101）；`node --test lib/store.test.js lib/live/*.test.js`（1862/1862）；另有 `node --check index.js`、`node scripts/build-client.mjs --check`、`node scripts/check-keys.mjs`、`npm run check:js`、`node --test scripts/release.test.mjs`、`node scripts/render-check.mjs` 闸门结果见交付报告。
