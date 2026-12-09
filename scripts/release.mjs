#!/usr/bin/env node
// Release: aggregate changelog.d/ fragments into one CHANGELOG.md section and bump package.json +
// package-lock.json. Run it on release/x.y.z (see docs/delivery.md); --dry-run works on any branch.
//
// The point of the split: a change records itself once, in its own fragment, and never touches the shared
// version or the top of CHANGELOG.md. Parallel feature branches therefore cannot conflict on either, and the
// version number becomes a release marker again instead of a commit counter.
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUMP_RANK, bumpFor, compareVersions, insertReleaseSection, latestReleaseVersion, nextVersion,
  parseFragment, parseVersion, releaseDate, renderReleaseSection,
} from './release-lib.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const FRAGMENT_DIR = join(ROOT, 'changelog.d')
const CHANGELOG = join(ROOT, 'CHANGELOG.md')
const PACKAGE = join(ROOT, 'package.json')
const LOCK = join(ROOT, 'package-lock.json')

const USAGE = `用法：node scripts/release.mjs [--dry-run] [--skip-gates] [--patch|--minor|--major | --version x.y.z]

  默认在 release/x.y.z 分支上运行：聚合 changelog.d/、写入 CHANGELOG.md、升 package.json 与 package-lock.json，
  删掉碎片，再跑 npm run gates（失败会恢复全部文件）。
  --dry-run        只打印将发布的版本与 CHANGELOG 节，不改任何文件
  --skip-gates     不跑 gates（只用于本地排查）
  --patch|--minor|--major  强制 bump 类型，不能低于碎片要求的类型
  --version x.y.z  直接指定版本（必须大于当前版本且不低于碎片要求的版本）
  --allow-branch   跳过 release/* 分支检查（不要用于正式发布）
`

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`FAIL ${message}`)
  process.exit(1)
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = { bump: /** @type {string | null} */ (null), version: /** @type {string | null} */ (null), dryRun: false, skipGates: false, allowBranch: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--skip-gates') args.skipGates = true
    else if (arg === '--allow-branch') args.allowBranch = true
    else if (arg === '--patch' || arg === '--minor' || arg === '--major') {
      if (args.bump) fail('只能指定一个 --patch / --minor / --major')
      args.bump = arg.slice(2)
    } else if (arg === '--version') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) fail('--version 需要一个 x.y.z 参数')
      if (args.version) fail('--version 只能出现一次')
      args.version = value
      index += 1
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(USAGE)
      process.exit(0)
    } else {
      fail(`未知参数：${arg}\n\n${USAGE}`)
    }
  }
  if (args.bump && args.version) fail('--version 与 --patch/--minor/--major 不能同时使用')
  return args
}

/** @returns {string} */
function currentBranch() {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

/** @returns {string} */
function worktreeStatus() {
  return execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim()
}

/** @returns {Array<{ file: string, path: string, type: string, title: string, body: string }>} */
function readFragments() {
  if (!existsSync(FRAGMENT_DIR)) fail('没有 changelog.d/；每个改动都应新增一个碎片（格式见 changelog.d/README.md）')
  const files = readdirSync(FRAGMENT_DIR)
    .filter(name => name.endsWith('.md') && name !== 'README.md')
    .sort()
  if (files.length === 0) fail('changelog.d/ 里没有碎片；每个改动都应新增一个（格式见 changelog.d/README.md）')
  return files.map(name => {
    const path = join(FRAGMENT_DIR, name)
    try {
      return { ...parseFragment(readFileSync(path, 'utf8'), name), path }
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  })
}

const args = parseArgs(process.argv.slice(2))

const pkgText = readFileSync(PACKAGE, 'utf8')
const lockText = readFileSync(LOCK, 'utf8')
const changelogText = readFileSync(CHANGELOG, 'utf8')
const pkg = JSON.parse(pkgText)
const lock = JSON.parse(lockText)
const current = pkg.version

try {
  parseVersion(current)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
if (lock.version !== current) fail(`package-lock.json 是 ${lock.version}，package.json 是 ${current}；先对齐再发布`)
const latest = latestReleaseVersion(changelogText)
if (latest !== current) fail(`CHANGELOG.md 最新发布节是 ${latest ?? '(没有)'}，package.json 是 ${current}；先对齐再发布`)

const fragments = readFragments()
const floor = bumpFor(fragments.map(fragment => fragment.type))

let version = ''
if (args.version) {
  version = String(args.version)
  try {
    parseVersion(version)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  if (compareVersions(version, current) <= 0) fail(`--version ${version} 必须大于当前版本 ${current}`)
  const floorVersion = nextVersion(current, floor)
  if (compareVersions(version, floorVersion) < 0) {
    fail(`碎片里有 ${floor} 级变更，--version ${version} 低于最低应发版本 ${floorVersion}`)
  }
} else {
  const chosen = args.bump ?? floor
  if (args.bump && BUMP_RANK[args.bump] < BUMP_RANK[floor]) {
    fail(`碎片里有 ${floor} 级变更，不能只发 ${args.bump}；最低应发 ${nextVersion(current, floor)}`)
  }
  version = nextVersion(current, chosen)
}

const branch = currentBranch()
if (!args.dryRun) {
  const releaseBranch = /^release\/(\d+\.\d+\.\d+)$/.exec(branch)
  if (!releaseBranch) {
    if (!args.allowBranch) {
      fail(`发布脚本要在 release/x.y.z 分支上运行（当前：${branch || '未知'}）。先创建 release/${version}，或确认后用 --allow-branch。`)
    }
  } else if (releaseBranch[1] !== version) {
    fail(`分支名 ${branch} 与计算出的版本 ${version} 不一致；用 git branch -m release/${version} 改名后重试。`)
  }
  const dirty = worktreeStatus()
  if (dirty) fail(`工作树有未提交改动，发布会把它们混进来：\n${dirty}\n先提交或清理后再运行。`)
}

const date = releaseDate()
const section = renderReleaseSection({ version, date, fragments })
const nextChangelog = insertReleaseSection(changelogText, section)

if (args.dryRun) {
  console.log(`当前版本 ${current}；${fragments.length} 个碎片（最高 ${floor}）→ 发布 ${version}`)
  if (!/^release\//.test(branch)) console.log(`提示：当前分支 ${branch || '未知'} 不是 release/*；正式发布前新建 release/${version}。`)
  console.log(`\n${section}\n`)
  process.exit(0)
}

pkg.version = version
if (!lock.packages || !lock.packages['']) fail('package-lock.json 缺少 packages[""]，无法同步根版本')
lock.version = version
lock.packages[''].version = version

const backups = [
  { path: CHANGELOG, text: changelogText },
  { path: PACKAGE, text: pkgText },
  { path: LOCK, text: lockText },
  ...fragments.map(fragment => ({ path: fragment.path, text: readFileSync(fragment.path, 'utf8') })),
]
function restore() {
  for (const backup of backups) writeFileSync(backup.path, backup.text)
}

try {
  writeFileSync(PACKAGE, `${JSON.stringify(pkg, null, 2)}\n`)
  writeFileSync(LOCK, `${JSON.stringify(lock, null, 2)}\n`)
  writeFileSync(CHANGELOG, nextChangelog)
  for (const fragment of fragments) unlinkSync(fragment.path)
} catch (error) {
  restore()
  fail(`写入失败，已恢复原文件：${error instanceof Error ? error.message : String(error)}`)
}

if (!args.skipGates) {
  console.log(`\n发布 ${version}：${fragments.length} 个碎片已聚合，运行 npm run gates …`)
  const result = spawnSync('npm', ['run', 'gates'], { cwd: ROOT, stdio: 'inherit' })
  if (result.status !== 0) {
    restore()
    fail(`gates 未通过（exit ${result.status ?? 'unknown'}）；已恢复 CHANGELOG/package/lock 与全部碎片。`)
  }
}

console.log(`\n发布 ${version} 已写入。下一步：`)
console.log(`  git add -A && git commit -m "chore(release): ${version}"`)
console.log(`  git push -u origin ${branch}`)
console.log('  # auto-pr 会按 release/* 向 main 开 PR；合并后：')
console.log(`  git tag -a v${version} -m "v${version}" && git push origin v${version}`)
console.log('  npm run pack:release')
