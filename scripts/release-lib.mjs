// Pure helpers for the release flow: fragment parsing, version math and CHANGELOG rendering.
// No fs/git here on purpose — scripts/release.test.mjs exercises every rule without touching the repo.
//
// A fragment lives in changelog.d/ and is written by the change itself (not at release time):
//
//   ---
//   type: feat
//   title: 一句话标题
//   ---
//   背景：…
//   修改点：…
//   验证：…
//
// The release script aggregates all fragments into one CHANGELOG section and bumps the version by the
// highest type present. `breaking` only appears at release time when a human says so; a fragment declares
// it explicitly because the change, not the release script, knows whether it breaks consumers.

/** @typedef {'breaking' | 'feat' | 'fix' | 'perf' | 'docs' | 'chore'} FragmentType */

export const FRAGMENT_TYPES = ['breaking', 'feat', 'fix', 'perf', 'docs', 'chore']

/** Lower number renders first inside one release. */
const TYPE_RANK = { breaking: 0, feat: 1, fix: 2, perf: 3, docs: 4, chore: 5 }

/** @type {Record<string, number>} */
export const BUMP_RANK = { patch: 1, minor: 2, major: 3 }

/**
 * Parse one changelog.d fragment. Throws with the file name so the release stops on the first malformed
 * fragment instead of writing a half-understood release section.
 * @param {string} text
 * @param {string} [file]
 * @returns {{ file: string, type: FragmentType, title: string, body: string }}
 */
export function parseFragment(text, file = 'fragment') {
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  const front = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(source)
  if (!front) throw new Error(`${file}: 缺少 frontmatter（首行 ---，内含 type 与 title）`)
  /** @type {Record<string, string>} */
  const meta = {}
  for (const raw of front[1].split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.indexOf(':')
    if (at <= 0) throw new Error(`${file}: frontmatter 行无法解析：${line}`)
    meta[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  const type = meta.type ?? ''
  if (!FRAGMENT_TYPES.includes(type)) {
    throw new Error(`${file}: type 必须是 ${FRAGMENT_TYPES.join(' | ')}（现在是 ${type || '空'}）`)
  }
  const title = meta.title ?? ''
  if (!title) throw new Error(`${file}: 缺少 title`)
  const body = front[2].trim()
  if (!body) throw new Error(`${file}: 正文为空`)
  return { file, type, title, body }
}

/**
 * The release bump is the highest bump any fragment asks for: breaking > feat > everything else.
 * @param {string[]} types
 * @returns {'patch' | 'minor' | 'major'}
 */
export function bumpFor(types) {
  if (!Array.isArray(types) || types.length === 0) throw new Error('至少需要一个变更碎片')
  /** @type {'patch' | 'minor' | 'major'} */
  let bump = 'patch'
  for (const type of types) {
    if (!FRAGMENT_TYPES.includes(type)) throw new Error(`未知碎片类型：${type}`)
    if (type === 'breaking') bump = 'major'
    else if (type === 'feat' && bump !== 'major') bump = 'minor'
  }
  return bump
}

/**
 * @param {string} value
 * @returns {{ major: number, minor: number, patch: number }}
 */
export function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value ?? '').trim())
  if (!match) throw new Error(`版本号必须是 x.y.z：${value}`)
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/**
 * @param {{ major: number, minor: number, patch: number }} parts
 * @returns {string}
 */
export function formatVersion(parts) {
  return `${parts.major}.${parts.minor}.${parts.patch}`
}

/**
 * @param {string | { major: number, minor: number, patch: number }} left
 * @param {string | { major: number, minor: number, patch: number }} right
 * @returns {number}
 */
export function compareVersions(left, right) {
  const a = typeof left === 'string' ? parseVersion(left) : left
  const b = typeof right === 'string' ? parseVersion(right) : right
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
}

/**
 * Standard semver bump. The repo is on 1.x; 0.x would map breaking→minor, which is deliberately not
 * special-cased here — the release script refuses to guess a 0.x policy.
 * @param {string} current
 * @param {'patch' | 'minor' | 'major'} bump
 * @returns {string}
 */
export function nextVersion(current, bump) {
  const v = parseVersion(current)
  if (bump === 'major') return `${v.major + 1}.0.0`
  if (bump === 'minor') return `${v.major}.${v.minor + 1}.0`
  if (bump === 'patch') return `${v.major}.${v.minor}.${v.patch + 1}`
  throw new Error(`未知版本提升类型：${bump}`)
}

/**
 * @param {Array<{ file: string, type: string }>} fragments
 * @returns {Array<{ file: string, type: string }>}
 */
export function sortFragments(fragments) {
  return [...fragments].sort((a, b) => {
    const rank = (TYPE_RANK[a.type] ?? 99) - (TYPE_RANK[b.type] ?? 99)
    if (rank !== 0) return rank
    return a.file < b.file ? -1 : a.file > b.file ? 1 : 0
  })
}

/**
 * @param {{ version: string, date: string, fragments: Array<{ file: string, type: FragmentType, title: string, body: string }> }} input
 * @returns {string}
 */
export function renderReleaseSection({ version, date, fragments }) {
  parseVersion(version)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? ''))) throw new Error(`发布日期必须是 YYYY-MM-DD：${date}`)
  if (!Array.isArray(fragments) || fragments.length === 0) throw new Error('发布至少需要一个变更碎片')
  const blocks = sortFragments(fragments).map(fragment => `### ${fragment.title}\n\n${fragment.body.trim()}`)
  return `## [${version}] — ${date}\n\n${blocks.join('\n\n')}`
}

/**
 * Insert a new release section above the newest existing `## [x.y.z]` heading, keeping the file header.
 * @param {string} changelog
 * @param {string} section
 * @returns {string}
 */
export function insertReleaseSection(changelog, section) {
  const text = String(changelog ?? '').replace(/\r\n?/g, '\n')
  const block = String(section ?? '').trim()
  if (!block) throw new Error('发布节为空')
  const marker = /^## \[/m.exec(text)
  if (!marker) return `${text.trimEnd()}\n\n${block}\n`
  const head = text.slice(0, marker.index).replace(/\s*$/, '')
  const tail = text.slice(marker.index)
  return `${head}\n\n${block}\n\n${tail}`
}

/**
 * @param {string} changelog
 * @returns {string | null}
 */
export function latestReleaseVersion(changelog) {
  const match = /^## \[(\d+\.\d+\.\d+)\]/m.exec(String(changelog ?? ''))
  return match ? match[1] : null
}

/**
 * Local calendar date, because a release entry is for the maintainer's day, not UTC's.
 * @param {Date} [now]
 * @returns {string}
 */
export function releaseDate(now = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
