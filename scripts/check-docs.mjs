#!/usr/bin/env node
// docs/pages.md claims specific labels exist in the UI. Documenting a label that was renamed is how a doc starts lying,
// so pin the claims that name a visible string: the phrase must be in the doc AND its marker in the client source.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { latestReleaseVersion, parseFragment } from './release-lib.mjs'
import { auditOrchestrationProgress } from './orchestration-progress.mjs'

const pages = readFileSync(new URL('../docs/pages.md', import.meta.url), 'utf8')
const client = ['cockpit.js', 'shell.js', 'flow.js', 'settings.js', 'members.js', 'live-model.js', 'controls.js',
  'widgets.js', 'ticket-detail.js', 'source.js', 'trigger.js', 'eval.js']
  .map(name => readFileSync(new URL(`../client/src/${name}`, import.meta.url), 'utf8')).join('\n')

const CLAIMS = [
  { phrase: '合格线材料', marker: "'ck.new.reportTitle'" },
  { phrase: '面板预览 · 未发到群', marker: "'ck.new.notSent'" },
  { phrase: '逐条 AC 的出处', marker: "'ck.package.sources'" },
  { phrase: '本轮已用 tokens', marker: "'ck.package.usedTokens'" },
  { phrase: '引擎 N 分钟没有轮询', marker: "'shell.pollStale'" },
  { phrase: '今日已交付', marker: "'shell.deliveredToday'" },
  { phrase: '事实抽屉', marker: 'sa-flow-drawer' },
  { phrase: '保留清单', marker: 'stop-sheet' },
]

// The version lives in three places; two of them drift silently (package-lock sat at 1.1.17 while the package was 1.5.164).
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')

const missing = []
if (lock.version !== pkg.version) missing.push(`package-lock.json says ${lock.version}, package.json says ${pkg.version}`)
const latestRelease = latestReleaseVersion(changelog)
if (latestRelease !== pkg.version) missing.push(`CHANGELOG.md latest release is ${latestRelease ?? '(none)'}, package.json says ${pkg.version}`)

// A fragment is a change's record until the next release aggregates it. Validate it in the same gate CI runs,
// so a malformed fragment fails on the change's branch instead of at release time.
const fragmentDir = new URL('../changelog.d/', import.meta.url)
const fragmentFiles = existsSync(fragmentDir)
  ? readdirSync(fragmentDir).filter(name => name.endsWith('.md') && name !== 'README.md')
  : []
for (const name of fragmentFiles) {
  try {
    parseFragment(readFileSync(new URL(name, fragmentDir), 'utf8'), name)
  } catch (error) {
    missing.push(`changelog.d/${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
// A release branch must be built by scripts/release.mjs, which deletes every fragment it aggregated.
const ciBranch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || ''
if (ciBranch.startsWith('release/') && fragmentFiles.length > 0) {
  missing.push(`release branch ${ciBranch} still has ${fragmentFiles.length} changelog.d fragment(s): ${fragmentFiles.join(', ')}`)
}
for (const claim of CLAIMS) {
  if (!pages.includes(claim.phrase)) missing.push(`docs/pages.md no longer mentions ${claim.phrase}`)
  if (!client.includes(claim.marker)) missing.push(`client source has no ${claim.marker} (the doc claims ${claim.phrase})`)
}
// Docs also name panel classes (`sa-…`) to explain which block they describe. A renamed class turns that sentence into a
// riddle, so require each class the docs mention to exist in the client source.
const DOC_CLASSES = [...new Set((pages.match(/`(sa-[a-z0-9-]+)`/g) ?? []).map(hit => hit.slice(1, -1)))]
for (const className of DOC_CLASSES) {
  if (!client.includes(className)) missing.push(`docs/pages.md names ${className}, but no client source emits it`)
}

const repoRoot = new URL('../', import.meta.url)
const progressAudit = auditOrchestrationProgress({
  requirements: readFileSync(new URL('../docs/system-requirements.md', import.meta.url), 'utf8'),
  progress: readFileSync(new URL('../docs/ac-orch-progress.md', import.meta.url), 'utf8'),
  exists: path => {
    const target = new URL(path, new URL('../docs/', import.meta.url))
    return target.href.startsWith(repoRoot.href) && existsSync(target)
  },
})
missing.push(...progressAudit.errors.map(error => `AC progress: ${error}`))

// Method package entry points: each doc must keep pointing at the plan, the repo method config and the SPEC registry.
const METHOD_ENTRY_FILES = ['AGENTS.md', 'docs/README.md', 'docs/self-development.md']
const METHOD_ENTRY_REFS = ['docs/plans/methodology-implementation.md', 'sa-method.json', 'docs/specs/registry.json']
for (const rel of METHOD_ENTRY_FILES) {
  const text = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
  for (const ref of METHOD_ENTRY_REFS) {
    if (!text.includes(ref)) missing.push(`${rel} no longer references ${ref}`)
  }
}

if (missing.length) {
  for (const line of missing) console.error(`STALE ${line}`)
  process.exit(1)
}
console.log(`OK: ${CLAIMS.length} documented labels still exist in the client; CHANGELOG ${pkg.version}; ${fragmentFiles.length} pending fragment(s)`)
console.log(`OK: ${progressAudit.rowCount} AC-ORCH statuses, evidence references and summary counts agree; this is not AC acceptance`)
