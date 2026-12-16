---
type: feat
title: 面板自举方法包与本地/CI 方法检查（UC-METHOD-BOOTSTRAP）
---
背景：按 `docs/plans/methodology-implementation.md` §9.5 / §10 S5 为面板仓库补齐自身方法包，并把内置方法检查固化为本地与 CI 同源闸门。

修改点：
- 新增 `sa-method.json`、`docs/standards/{method,architecture,testing,documentation}.md`、`docs/standards/architecture-baseline.json` 与 `docs/evidence/README.md`。
- 新增 `docs/specs/registry.json` 与首个正式 spec-v1 SPEC `docs/specs/ui/settings-impact.md`（UI-IMPACT，六条场景覆盖 H/E/INV 与人工）。
- 新增 `scripts/check-method.mjs`（读取配置并依次运行 `builtin:spec/trace/architecture/docs`），在 `scripts/gates.mjs` 与 `.github/workflows/ci.yml` 加入同一命令。
- 更新 `AGENTS.md`、`docs/README.md`、`docs/self-development.md` 方法入口与 shadow→enforce 说明，并在 `scripts/check-docs.mjs` 断言入口引用；新增 `lib/live/method-bootstrap.test.js`。
- 未改 `docs/specs/use-cases/*`、`client/src/*`、`client/index.js`、`package.json` 版本与 `CHANGELOG.md`。

验证：
- `node scripts/check-method.mjs`：spec/trace/architecture(skipped)/docs 全部通过。
- `node --test lib/live/method-bootstrap.test.js`：6/6 通过。
- 其余仓库闸门由执行器统一运行（本节点不执行提交/推送/部署脚本）。
