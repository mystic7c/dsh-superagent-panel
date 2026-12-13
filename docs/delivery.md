# 交付与发布（GitHub）

本仓库的分支模型是 GitFlow：`main` 只放发布（打 tag），`develop` 是集成分支，工单/改动的交付分支是
`feature/<name>` 并合入 `develop`。

## 交付桥

执行器（或人）把 `feature/<name>` 推到 GitHub 后，`.github/workflows/auto-pr.yml` 按分支前缀自动开 PR：

| 分支前缀 | 目标 |
| --- | --- |
| `feature/**` | `develop` |
| `fix/**` | `develop` |
| `chore/**` | `develop` |
| `docs/**` | `develop` |
| `release/**` | `main` |
| `hotfix/**` | `main` |

自动创建前先比较来源分支相对目标分支的新增提交数。刚建立且没有新增提交的分支以成功状态跳过，后续推入实际改动时再创建 PR。比较查询失败保留失败状态，便于检查权限或连接问题。桥接行为的回归检查由 `scripts/auto-pr.test.mjs` 在工作流中执行。

由 Actions 开的 PR 不能被同一个 token 合并，必须由有权审阅者或用户明确授权的 Agent 留证评审后合并。

- 对 github.com 推送**不要带 GitLab push options**（`-o merge_request.*`）：GitHub 忽略它们，且实测带 options
  的推送会被服务端以 `no voting servers succeeded` 拒绝。
- 合并请用 **merge commit**（或 fast-forward），不要 squash：面板用
  `git merge-base --is-ancestor <commit> origin/<baseBranch>` 判断改动是否已进集成分支。
- `live.json` 里本仓库的仓库项用 `verifyMode: "manual"`、`createMr: "push"`、`ci: false`——闸门由执行器在本地跑，
  不需要远端 CI 通过后才允许开 PR；但 PR 合并前 CI（`.github/workflows/ci.yml`）必须是绿的。

## 面板侧的工单状态

推送输出中的 pull/new 创建入口只用于创建 PR，不能证明真实 PR 已存在，也不能仅凭该链接判定 `mr-open`。
应查询并核对真实 PR 的 PR 编号、来源分支；来源分支须对应本次工单的交付分支。

PR 创建后，还须核对目标分支、实际 head SHA 和本次交付提交：目标分支应为经确认的交付目标（本仓库工单为
`develop`），PR 的实际 head SHA 必须与本次交付提交完全一致。分支引用或本地基线 SHA 不能替代实际 PR head。
上述信息未知或不一致时保持待核对，不能判定就绪；配置与授权目标不一致时须先解决差异。

`pr-ready` 要求在该精确 head 上，Node 22 的 `test (22)` 和 Node 24 的 `test (24)` 两项必需检查均通过。
检查缺失、排队、运行中、失败，或仅有旧 head 的通过记录，都不足以判定就绪；head 变化后须重新核对。
本地闸门通过不能替代远端该 head 的必需检查。`pr-ready` 表示可供人工审阅，不等于已合并或验收通过。
PR 合并进 `develop` 后自动转 `merged`，再由人验收。

GitHub 查询遇到限流时，保持待核对并保留原 PR 编号和 head SHA；恢复认证查询后，重新核对同一 PR 的目标分支、来源分支和交付提交，再判断 pr-ready。

## 版本与 CHANGELOG

开发中的每个改动在 `changelog.d/` 写一个碎片（格式见 `changelog.d/README.md`），**不升版本、不改 `CHANGELOG.md`**。
发布时在 `release/x.y.z` 分支运行 `node scripts/release.mjs`：聚合碎片、按最高类型定版（breaking→major、feat→minor、
其余→patch）、同步 `package.json`/`package-lock.json`、删除碎片并跑 gates。1.x 从 1.6.0 起按批次发版。

## 发布（维护者）

1. 在 `develop` 上运行 `node scripts/release.mjs --dry-run` 确认版本，然后 `git switch -c release/<x.y.z>`；
   运行 `node scripts/release.mjs`，提交 `chore(release): <x.y.z>` 并推送（auto-pr 按 `release/*` 向 `main` 开 PR）。
2. PR 合并（merge commit）后注释 tag：`git tag -a vX.Y.Z -m "vX.Y.Z — …" && git push origin vX.Y.Z`。
3. 打 tarball 并附到 Release（也留一份到仓库外的 `releases/`，桌面端从这里装）：
   ```bash
   npm run pack:release          # 产物：../releases/dsh-superagent-panel-X.Y.Z.tgz
   gh release create vX.Y.Z --title "vX.Y.Z — …" --notes-file notes.md ../releases/dsh-superagent-panel-X.Y.Z.tgz
   ```
4. npm 发布（**暂未启用**，目前只走 GitHub Release 的 tarball）：启用时执行
   ```bash
   npm publish --dry-run          # 先看文件清单；files 白名单在 package.json，private 必须已删除
   npm publish --access public    # 需要 npm 登录；package.json 的 publishConfig.access 已是 public
   ```
5. 回合并：`chore/backmerge-X.Y.Z` 从 `main` 开 PR 回 `develop`（交付桥覆盖 `chore/**`，会自动开 PR）。

本机桌面 profile 只认 `main` 的打包产物：`scripts/local-install.mjs` 显式安装新 tarball 后在面板里重载插件。
不要直接向 `main`/`develop` 推改动（bootstrap 例外由维护者执行）。
