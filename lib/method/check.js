import { METHOD, validateMethodOverride, resolveEffectiveMethod } from './sa-method.v1.js'
import { methodDigestOf, validateSpecV1Tree } from '../live/specs.js'

/**
 * `builtin:spec` — pure spec-v1 repository check. Validates the registry, frontmatter, sections, AC table, global
 * scenario ids, Superseded replacements, ownership uniqueness and local links, returning `file:line` diagnostics
 * instead of throwing. Shares the probe's validation core so both sides cannot drift.
 *
 * @param {{ root?: string, method?: Record<string, any> }} [options]
 */
export async function checkSpec(options = {}) {
  const root = String(options.root ?? '').trim()
  let method = METHOD
  /** @type {Array<{ file: string, line: number, message: string }>} */
  const diagnostics = []
  if (options.method !== undefined) {
    const raw = options.method
    const isPlain = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    // Historical callers may hand over a full method object; only the repository-override keys are validated here,
    // while the specs kind is still honoured so a non-spec-v1 repository is reported as such.
    const candidate = isPlain
      ? Object.fromEntries(['protocol', 'profile', 'paths', 'checks', 'risk', 'mode']
        .filter(key => Object.prototype.hasOwnProperty.call(raw, key))
        .map(key => [key, raw[key]]))
      : raw
    const validated = validateMethodOverride(candidate, { scope: 'repo', field: 'method' })
    if ('errors' in validated) {
      for (const error of validated.errors) {
        diagnostics.push({
          file: 'live.json',
          line: 0,
          message: `方法配置非法：${error.field ? `${error.field}：` : ''}${error.message}`,
        })
      }
    } else {
      const specs = isPlain && raw.specs !== undefined ? raw.specs : { kind: 'spec-v1' }
      method = resolveEffectiveMethod({ repo: validated.value, specs })
    }
  }
  if (method.specs?.kind !== 'spec-v1') {
    diagnostics.push({ file: 'live.json', line: 0, message: 'builtin:spec 只适用于 specs.kind 为 spec-v1 的仓库' })
  } else if (!root) {
    diagnostics.push({ file: 'live.json', line: 0, message: '仓库路径为空' })
  } else if (!diagnostics.length) {
    const idPattern = method.scenarios?.idPattern && method.scenarios.idPattern !== METHOD.scenarios.idPattern
      ? method.scenarios.idPattern : undefined
    const outcome = await validateSpecV1Tree({
      root,
      specsPath: method.specs.dir,
      registry: method.specs.registry,
      ...(idPattern ? { idPattern } : {}),
      requireKinds: Array.isArray(method.scenarios?.requireKinds) ? method.scenarios.requireKinds : undefined,
    })
    for (const error of outcome.errors) diagnostics.push(error)
  }
  diagnostics.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.message.localeCompare(b.message))
  return {
    ok: diagnostics.length === 0,
    check: 'builtin:spec',
    diagnostics: diagnostics.map(item => ({
      ...item,
      text: `${item.file}:${item.line}: ${item.message}`,
    })),
    methodProfile: method.profile,
    methodDigest: methodDigestOf(method),
  }
}
