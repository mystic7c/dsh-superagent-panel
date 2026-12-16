# 用面板开发本仓库（自开发）

本仓库也在 `live.json` 的 `repos[]` 里注册成一个受管仓库（id `dsh-superagent-panel`），所以可以「用面板开发面板」：
执行页手工建单 → 执行器在 git worktree 里让 worker 改代码 → 跑 6 个闸门 → 提交并推送 `feature/<ticketId>` →
GitHub Actions 自动开 PR → 人工评审合并 → 面板巡检到合入后等人验收。配置在 `live.json`（默认
`~/.dsh/superagent/live.json`，`DSH_SUPERAGENT_STATE_DIR` 可改状态目录）的仓库项里，关键字段如下
（只列关键字段；本机路径、`timeoutMs` 等从略）：

## 仓库配置（`live.json`）

```json
{
  "id": "dsh-superagent-panel",
  "baseBranch": "develop",
  "verifyMode": "manual",
  "acceptance": "merged",
  "gates": [
    { "name": "syntax", "command": "node --check index.js" },
    { "name": "client-build", "command": "node scripts/build-client.mjs --check" },
    { "name": "i18n", "command": "node scripts/check-keys.mjs" },
    { "name": "host-tests", "command": "node --test lib/live/*.test.js" },
    { "name": "render", "command": "node scripts/render-check.mjs" },
    { "name": "isolated", "command": "node scripts/isolated-verify.mjs" }
  ],
  "gitlab": {
    "baseUrl": "https://github.com",
    "project": "mystic7c/dsh-superagent-panel",
    "targetBranch": "develop",
    "createMr": "push",
    "ci": false
  }
}
```

- **`verifyMode: "manual"`**：不做 CI/UAT 观察，只认一个远端事实——工单的提交是否已合入集成分支 `develop`
  （`git merge-base --is-ancestor <commit> origin/develop`，分支取自 `baseBranch`）。本仓库只有 `pull/new` 链接、
  没有 MR iid，所以合并判定实际走 ancestry。发布到 `main` 由人做 release 合并，不参与工单验收。
- **`acceptance: "merged"`**：合入不等于完成。工单到 `merged` 后阶段仍是「等待人」，要在工单详情的「验收」
  里点「验收通过」（或记录拒绝原因打回）才会离开待处理列表。
- **`createMr: "push"`**：执行器只推 `feature/<ticketId>` 分支，不通过 API 建 MR；GitHub 不消费 GitLab 的
  `merge_request.*` push options（实测带 options 的推送还会被服务端拒绝），推送输出里的
  `.../pull/new/<branch>` 链接会被面板解析成 pending MR。
- **`ci: false`**：本仓库没有面板可观察的 CI 流水线，发布后直接从 `working` 进入 `mr-open`，不经过 `ci-pending`。
- 字段名沿用面板的 `gitlab.*`（即使仓库托管在 GitHub）；`baseUrl` 指向 github.com 时执行器不带 GitLab push
  options，PR 交给 `.github/workflows/auto-pr.yml`。

## 分支策略（GitFlow）

- `main`：发布分支，只接收 `release/**` 与 `hotfix/**` 的合并；每次发布打 tag（`v0.4.13` 起）。本机安装跟随
  `main` 的打包产物（见「本机安装（main 打包产物）」）。
- `develop`：集成分支，工单的 `feature/<ticketId>` 都合到这里；`live.json` 的 `baseBranch`/`targetBranch` 指向它。
- `feature/**`：执行器为每张工单推送的交付分支，auto-pr 以 `develop` 为 base 开 PR。
- `release/<version>`（从 `develop` 切出）与 `hotfix/<version>`（从 `main` 切出）：auto-pr 以 `main` 为 base 开 PR；
  合并后打 tag，并把 `develop` 回合并一次，避免 release 分支上的修复丢失。

`develop` 首次创建：`git checkout -b develop && git push -u origin develop`。

## 6 个闸门

6 个闸门由执行器按顺序执行，任一失败就停下，不会继续提交或推送（失败门保留 exit code、超时标记与输出末尾）：

| 闸门 | 命令 | 验证什么 |
| --- | --- | --- |
| `syntax` | `node --check index.js` | Host 半 `index.js` 语法 |
| `client-build` | `node scripts/build-client.mjs --check` | `client/index.js` 与 `client/src/` 是否同步（改了源码没重建就失败） |
| `i18n` | `node scripts/check-keys.mjs` | 客户端用到的文案 key 都存在，中英文词典 key 一致；并盘点 Host（`lib/live/*.js` 与 `index.js`）程序 twin 的全部稳定点分 code（`reason.<code>`），校验中英词条齐全、占位符一致、静态 `values` 键一致与源码重复 key，输出各 code 家族数量及动态扫描边界 |
| `host-tests` | `node --test lib/live/*.test.js` | Host 全量单测（当前 556 个） |
| `render` | `node scripts/render-check.mjs` | jsdom 渲染回归（jsdom/React 来自仓库 devDependencies） |
| `isolated` | `node scripts/isolated-verify.mjs` | 起一个隔离 DSH（临时 `DSH_HOME`/state、随机端口）加载本工作树的面板代码，用 Chrome headless CDP 实机渲染并检查侧栏入口、页签与空状态、console 无错误；结束后清理 |

执行器的闸门清单来自 `live.json` 的 `repo.gates`（上面只是仓库配置里的一份快照，增删闸门要改 `live.json`）。
0.4.15 起第 6 项 `isolated` 由 `node scripts/isolated-verify.mjs` 承担：临时 `DSH_HOME`/state 加真实 Chrome headless
CDP。因此本机需要 Chrome/Chromium，可用 `CHROME_PATH` 指定可执行文件（找不到时脚本报
`no Chrome/Chromium binary found (set CHROME_PATH)`）；脚本失败时会打印 `[isolated-verify] FAIL <原因>`，闸门结果里
能看到同样的输出。

## 方法包与检查

- 仓库自身的方法包入口：协议与实施切片见 `docs/plans/methodology-implementation.md`；配置见 `sa-method.json`；
  规范见 `docs/standards/`；正式 SPEC 登记表见 `docs/specs/registry.json`（首个试点为 `docs/specs/ui/settings-impact.md`）。
- 本地与 CI 同源检查命令：`node scripts/check-method.mjs`，依次运行 `builtin:spec`、`builtin:trace`、
  `builtin:architecture`（有基线时）与 `builtin:docs`；`scripts/gates.mjs` 与 `.github/workflows/ci.yml` 已包含同一命令。
- 面板运行态仍以 `live.json` 仓库项的 `method`/`specs` 解析有效方法；执行器在闸门阶段按有效方法自动并入 method 检查。
  `sa-method.json` 由 `scripts/check-method.mjs` 读取，不会自动改写 `live.json`。
- 既有 `ac-table` 仓库与 `docs/specs/use-cases/*` 保持兼容；切到 spec-v1 先在 `live.json` 用 `mode: "shadow"` 观察一轮
  （告警不阻断），稳定后再切 `"enforce"`（失败阻断提交/推送/交付），切换记录随配置快照与工单/目标活动留证。
  规范文档在 `docs/standards/`，只引用协议、不复制业务契约。

## 交付流程

1. 执行器为工单开 worktree，worker 只改工作树、不提交；交付前执行器核对改动（feature 分支前缀、受保护路径，
   见 `protectedPaths`）。
2. 闸门全部通过后提交并推送 `feature/<ticketId>` 到 `github.com/mystic7c/dsh-superagent-panel`。
3. 推送输出里的 `pull/new/<branch>` 链接被面板解析为 pending MR，工单进入 `mr-open`；没解析到链接时停在
   `pushed`（已推送、缺 MR），需要到 GitHub 上按分支手动开 PR。
4. `.github/workflows/auto-pr.yml` 按分支前缀自动开 PR（幂等：已有 PR 就跳过），PR 由人评审：
   `feature/**` → `develop`，`release/**` 与 `hotfix/**` → `main`。
5. 合并到 `develop` 请用 merge commit（不要 squash 或 rebase，fast-forward 可以）；原因见「常见坑」。

## 状态流转与失败处理

`queued`（建单）→ `working`（执行中）→ `mr-open`（已推送、待评审合并）→ `merged`（巡检发现合入，阶段仍是
「等待人」）→ 人工验收（记录 `links.acceptance` 后算完成）。

- 失败分支：闸门未通过停在 `gate-blocked`（可「重试该闸门」「放行」「终止」）；worker/提交/推送失败进入 `failed`。
- 失败时先看工单详情的「闸门结果」：失败门带 exit code 与是否超时；闸门暂停（`gate-blocked`）时横幅里能展开并
  复制失败输出末尾。运行记录保留同一次 run 的闸门、执行轨迹与报告，据此修复后重试。
- `live.json` 顶层的 `executor.autoRun` 为 `false`：手工建单只会进队列，不会自动开跑，执行与发布由人在工单详情
  触发。

## 无人值守到合并

默认执行器在「失败」和「合并」两处等人：worker 超时/崩溃直接落 `failed`；PR 检查全绿也只停在 `pr-ready`。
要把一条工单从目标跑到合入 `develop`，在 `live.json` 打开（保存立即生效，可在面板配置里改）：

```json
{ "executor": { "enabled": true, "autoRun": true, "allowPush": true,
  "allowMerge": true, "autoRetry": true, "autoRetryMax": 2, "timeoutMs": 4500000 } }
```

- `autoRetry`：`timeout` / `worker_failed` 不再判死，工单回到 `ready`，调度器每 15s 用最近的失败 run 续同一 worker
  会话，最多 `autoRetryMax` 次（0–6，默认 2），用尽才落 `failed`。worker 失联（`worker_lost`）本来就自动重试。
  人工「重跑工单」会清空重试预算。
- `allowMerge`：`pr-ready` 的必需检查全绿时，用 GitHub merge API 合并刚核对过 sha 的 head；目标节点终点从
  `pr-ready` 变成 `merged`。PR 在此之前被人先合掉的，也按 `merged` 收口。
- 冲突自动修复（`allowMerge` 打开时）：自动合并被拒且原因是冲突（GitHub 405 / GitLab `cannot_be_merged`）时，工单落
  `merge-blocked`；调度器每 15s 的修复轮次把分支 rebase 到最新基线，rebase 冲突则在新基线上重建，然后 force-push。
  每条工单最多自动修 2 次，之后仍停在 `merge-blocked` 等人（面板合并项写明原因）。
- `timeoutMs`：单轮 worker 预算，默认 25 分钟；大工单不调大，每轮都会超时，自动重试只是重复超时。
- **目标自动推进**（`executor.autoRun` 打开时，属于活跃目标的工单；放行闸门与 CI 修复还要求 `allowPush: true`）：在 15 秒调度里自动放行失败闸门（超时闸门不放行，每条工单最多 2 次）、
  CI 失败时追加失败项修订并重跑 worker（同一 head 最多 2 次、累计 4 次）、解除自动核对预算停放（至少间隔 60 秒重新核对 CI/UAT/MR）、
  交付完成后自动验收；每步写入工单 `autoAdvance`，上限用尽后仍停下等人。`spec.draft` 建出的起草工单会立即派发，
  全部规格缺口与编号规则写进工单正文。
- 仍然会停：闸门失败（自动推进次数用尽或闸门超时，等人重试/放行）、检查红（自动修复次数用尽，退回实施）、业务歧义（等人决定）。

## 自主推进（无人值守目标）

新建目标时在确认卡上勾选「自主推进」后，工作流控制器会按目标级授权自动跨过此前需要人点的节点；启动前先在确认卡上显示预检：

- **预检**：仓库启用 `change` / `converge` / `investigate-change` 工作流；规格可解析且范围有 AC（没有规格时按自举先起草，给出提醒）；`executor.enabled`、`autoRun`、`allowPush` 开启；`acceptance: merged` 时还要求 `allowMerge`；仓库有 Bot 且 `review-code` 指定 Bot 在范围内；有工程闸门；GitHub 推送/合并凭据可用。阻断项存在时服务端拒绝启动或开启。
- **自动契约确认**：`draft-requirements` 成功后，按当前规格摘要与 AC 快照写一条带审计的 `confirm` 决定（actor `goal-autonomy`，不伪造 target）；规格漂移或不可解析时停下。
- **自动绑定候选**：实施冻结候选或闸门产出候选后，自动写 `bind-candidate` 决定把 `contract.target` 绑到该提交（不升契约修订），复核、AC 验证与交付都绑定同一候选。
- **自动 AC 验证**：独立复核通过且工程闸门通过后，为非「人工」AC 写 `judge` 验证记录，证据指向落盘的复核/闸门摘要工件；人工 AC 仍停下等人确认，不会被程序代替。
- **自动合入与收口**：`change` 模板到 `pr-ready` 时在必需检查全绿且 `allowMerge` 时合并刚核对的 head，合入（`merged`）后才完成工作流与目标；`acceptance: merged` 的仓库不会在仅 `pr-ready` 时宣告目标完成。
- **自举接工作流**：没有规格的目标在开目标时自动建起草工单并派发（`autoRun` 开启时）；起草单合入、规格解析出 AC 后，同一个目标自动挂接工作流并继续，不新建目标。
- **仍然会停**：轮次/工单上限、闸门或 CI 自动修复次数用尽、复核不通过、业务歧义、环境故障、人工 AC、规格漂移、预检阻断。停下时保留台账、工作树与 PR。
- **暂停/恢复**：目标工作区的「自主推进」条显示节点进度与当前/等待节点，可暂停或恢复（`goal.autonomy`）；暂停后人工节点、自动验收与自动合并立即停止。停止的目标可在停驶页「恢复目标」（`goal.resume`）；被叫停的工单保持停止，需要时从队列重跑。
- **兼容**：没有 `autonomy` 字段的旧目标保持原有行为；新建目标未勾选自主推进时不会自动放行闸门、自动合并或自动验收。

## 入口

执行页 →「手工建单」→ 仓库下拉选择 **DSH Superagent Panel**（`live.json` 的默认仓库多半不是本仓库，别沿用默认），
填写标题与需求后创建；工单随后按上面的流程推进。自开发的典型操作路径是：手工建单 → 工单详情「干跑执行」
（worker 改工作树、跑闸门、不推送）→ 确认改动后「发布 MR」（重跑闸门再提交、推送）。合入 `develop` 只更新
集成分支，不会更新本机安装；把新版本装进日常界面要显式安装 `main` 的 tarball（见「本机安装（main 打包产物）」）。

## 本机安装（main 打包产物）

本机桌面 profile 的安装态**只来自 `main` 的打包产物**，不是开发工作树：

- profile 依赖是 `file:<tarball 绝对路径>`（例如 `file:/abs/path/to/releases/dsh-superagent-panel-0.4.21.tgz`，
  换成你自己机器上的路径）。
- `~/.dsh/profiles/desktop/node_modules/@mystic7c/dsh-superagent-panel` 是 tarball 解包后的**实体目录**，
  不是指向开发仓库的 `link:`。
- 升级必须**显式安装新 tarball**，再在面板的插件管理里重载插件并刷新页面；合并进 `develop`、在工作树里跑闸门
  都不会改动安装目录或运行态。

### 本地打包与安装

打包用 `npm run pack:release`（`scripts/pack-release.mjs`：`npm pack` 后把 scoped 文件名改成 `dsh-superagent-panel-<version>.tgz`）；安装用 `node scripts/local-install.mjs`（参数见下）。等价的纯手工步骤如下：

```bash
# 1) 在 dev 仓库的 main 分支打 tarball，产物落在仓库同级的 releases/
cd <dev-repo>
git switch main && git pull --ff-only
npm run pack:release
# 产物：../releases/dsh-superagent-panel-<version>.tgz（脚本负责把 npm pack 的 scoped 文件名改掉）

# 2) 备份 profile 的 package.json
PROFILE="$HOME/.dsh/profiles/desktop"
cp "$PROFILE/package.json" "$PROFILE/package.json.bak-local-install-$(date +%Y%m%d-%H%M%S)"

# 3) 删除旧包目录（或旧的 link）
rm -rf "$PROFILE/node_modules/@mystic7c/dsh-superagent-panel"

# 4) 把 tarball 解包到 profile node_modules 的包目录（tarball 内层是 package/）
TARBALL="$(cd ../releases && pwd)/dsh-superagent-panel-<version>.tgz"
mkdir -p "$PROFILE/node_modules/@mystic7c/dsh-superagent-panel"
tar -xzf "$TARBALL" -C "$PROFILE/node_modules/@mystic7c/dsh-superagent-panel" --strip-components=1

# 5) 把 profile dependency 改为 file:<tarball 绝对路径>
#    编辑 "$PROFILE/package.json" 的 dependencies：
#    "@mystic7c/dsh-superagent-panel": "file:/.../dsh-superagent-panel-<version>.tgz"

# 6) 在面板「插件管理」里重载该插件（或禁用→启用），然后刷新页面
```

也可以一条命令完成 2–5 步（默认从仓库同级 `releases/` 找当前版本的 tarball）：

```bash
node scripts/local-install.mjs              # 备份 → 解包 → 改 dependency（要求当前在 main 且工作树干净）
node scripts/local-install.mjs --dry-run    # 只校验并打印计划，不写盘
node scripts/local-install.mjs --verify     # 只读核对当前安装态
```

脚本支持 `--tarball <path>`（指定 tgz）与 `--profile-dir <path>`（默认
`$DSH_HOME/profiles/desktop`，通常 `~/.dsh/profiles/desktop`），并校验 tarball 内 `package.json` 的
`name`/`version` 与仓库一致。安装前要求 `main` 分支且工作树干净（`--allow-branch` 可放宽分支检查）；
它只写 profile 目录及其包目录，**不调用面板、不重启 DSH、不改 `live.json`**，失败时保留
`package.json.bak-local-install-*` 备份。

### 边改边看：哪一半要重启

`npm run dev`（`scripts/dev.mjs`）把 profile 软链到工作树，但两半的生效方式不同：

- **客户端**（`client/src/*`）：`node scripts/build-client.mjs` 之后刷新页面即可。
- **Host 半**（`index.js`、`lib/**`）：ESM 已在进程里加载过，`POST engine/reload` 不会重新求值模块——
  必须重启 dev 实例（`pkill -f "scripts/dev.mjs --port <port>"` 再起一次），否则看到的是旧代码。
  2026-12-06 就因此把「投影缺字段」误判成 bug：重启后 `acSources`/`budget`/`blockedBy` 全在。

### 升级边界

- `develop` 分支上的工单与 6 个闸门只作用于 `~/.dsh/superagent/worktrees/` 下的工作树；合并进 `develop`
  不会更新本机安装目录，也不会改变正在运行的插件。
- 只有显式安装新 tarball 并重载插件，运行态才会更新；release 合并到 `main` 后仍要手动打包安装一次。
- 回滚：保留 profile 的 `package.json.bak-local-install-*` 与旧 tarball。回滚时把备份覆盖回
  `$PROFILE/package.json`，再把旧 tarball 按步骤 4 解包回包目录，最后重载插件。

## 隔离实例验证（`scripts/isolated-verify.mjs`）

`render` 闸门用 jsdom 在 fixture 状态上跑，证明不了真实浏览器里的挂载；`isolated` 闸门改为起一个一次性的
DSH：临时 `DSH_HOME`（其中的一次性 profile 以 `link:` 装入本工作树的面板代码，**只用于该闸门，不是本机安装态**）
+ 临时 `DSH_SUPERAGENT_STATE_DIR` + 随机端口，用 Chrome headless 通过 CDP 打开 UI，断言侧栏「超级智能体」入口、
面板页签与空状态，并检查 console 无错误；截图写到 `verification/`（gitignore）。可单独运行：
`node scripts/isolated-verify.mjs`，默认清理临时目录，`--keep` 保留现场。

## 常见坑

- **merge commit 与 ancestry**：合并到 `develop` 请用 merge commit，不要 squash 或 rebase（fast-forward 可以）。
  面板用 `git merge-base --is-ancestor` 判断提交是否已进入 `develop`；squash/rebase 会重写 commit，ancestry 判定不到，
  工单会一直停在 `mr-open`。
- **GitHub 免费私库没有分支保护**：分支纪律靠约定：交付走 PR、不直接推 `main`/`develop`。
- **desktop profile 由 Electron 管理**：桌面 DSH 是 Electron 应用，`desktop` profile 的插件与依赖由应用内的
  Plugin Manager（`~/.dsh/profiles/desktop`）维护。当前安装态是 `file:<tarball>` + 实体包目录，不要改回开发
  工作树的 `link:`；升级用 `scripts/local-install.mjs`（或上面的手工步骤）显式安装新 tarball，再在
  Plugin Manager 里重载插件并刷新页面。否则会被应用升级或下一次 Plugin Manager 操作覆盖，运行态仍是旧代码。
