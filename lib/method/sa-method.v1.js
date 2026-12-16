/**
 * Built-in Method Pack profile (`sa-method/1` / `sa-method@1`).
 *
 * Pure data and pure functions only: no file system, network or state-directory access. The profile is
 * the system-owned default; repository configuration may narrow or supplement it, never relax it.
 */

export const METHOD_PROTOCOL = 'sa-method/1'
export const METHOD_PROFILE = 'sa-method@1'

/**
 * Deep-freeze an object/array graph so no caller can mutate the built-in profile.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(/** @type {any} */ (value)[key])
  }
  return value
}

/** Built-in Method Pack defaults (docs/plans/methodology-implementation.md §5.1). */
export const METHOD = deepFreeze({
  protocol: METHOD_PROTOCOL,
  profile: METHOD_PROFILE,
  specs: { kind: 'spec-v1', dir: 'docs/specs', registry: 'docs/specs/registry.json' },
  scenarios: {
    idPattern: '^AC-[A-Z0-9]+(?:-[A-Z0-9]+)*-\\d+$|^[A-Z0-9]+(?:-[A-Z0-9]+)*-(?:H|E|INV)-\\d+$',
    requireKinds: ['H', 'E', 'INV'],
    evidenceTypes: ['单测', '契约', 'UAT', '人工'],
  },
  review: { dimensions: ['architecture', 'contract', 'ux', 'data-effects'] },
  risk: {
    highGlobs: ['**/migrations/**', '**/live-json.js', '**/goal-access.js', '**/workflow-store.js', '**/verification.js'],
    mediumGlobs: ['client/src/**', 'lib/live/**'],
  },
  checks: {
    spec: 'builtin:spec',
    trace: 'builtin:trace',
    architecture: 'builtin:architecture',
    docs: 'builtin:docs',
  },
  autonomy: { allowHighRisk: false, allowUatAutoVerify: false },
})

/**
 * @typedef {Record<string, any>} PlainObject
 */

/**
 * @param {unknown} value
 * @returns {value is PlainObject}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * @param {unknown} value
 * @returns {any}
 */
function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (isPlainObject(value)) {
    /** @type {PlainObject} */
    const copy = {}
    for (const key of Object.keys(value)) copy[key] = cloneValue(value[key])
    return copy
  }
  return value
}

/**
 * Deep-merge a repository method config onto the built-in defaults (objects recurse, arrays/scalars replace).
 * @param {unknown} base
 * @param {unknown} override
 * @returns {any}
 */
function mergeConfig(base, override) {
  if (!isPlainObject(override)) return cloneValue(override)
  /** @type {PlainObject} */
  const result = {}
  if (isPlainObject(base)) {
    for (const key of Object.keys(base)) result[key] = cloneValue(base[key])
  }
  for (const key of Object.keys(override)) {
    const next = override[key]
    result[key] = isPlainObject(next) && isPlainObject(result[key])
      ? mergeConfig(result[key], next)
      : cloneValue(next)
  }
  return result
}

/**
 * Validate and normalize a repository method configuration.
 *
 * Missing config (`undefined`/`null`) yields the built-in `METHOD`; an unknown `protocol` or `profile` is rejected
 * fail-closed with the offending field and value; a valid config is deep-merged over the defaults without mutating
 * the config or `METHOD`.
 *
 * @param {unknown} [config]
 * @returns {{ ok: true, method: any } | { ok: false, errors: Array<{ field: string, value: unknown, message: string }> }}
 */
export function validateMethodConfig(config) {
  if (config === undefined || config === null) return { ok: true, method: METHOD }
  if (!isPlainObject(config)) {
    return { ok: false, errors: [{ field: 'config', value: config, message: '方法配置必须是对象' }] }
  }
  const errors = []
  if (Object.prototype.hasOwnProperty.call(config, 'protocol') && config.protocol !== METHOD_PROTOCOL) {
    errors.push({
      field: 'protocol',
      value: config.protocol,
      message: `未知的 protocol：${String(config.protocol)}（期望 ${METHOD_PROTOCOL}）`,
    })
  }
  if (Object.prototype.hasOwnProperty.call(config, 'profile') && config.profile !== METHOD_PROFILE) {
    errors.push({
      field: 'profile',
      value: config.profile,
      message: `未知的 profile：${String(config.profile)}（期望 ${METHOD_PROFILE}）`,
    })
  }
  if (errors.length) return { ok: false, errors }
  if (Object.keys(config).length === 0) return { ok: true, method: METHOD }
  const merged = mergeConfig(METHOD, config)
  merged.protocol = METHOD_PROTOCOL
  merged.profile = METHOD_PROFILE
  return { ok: true, method: merged }
}
