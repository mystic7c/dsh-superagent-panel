/**
 * Built-in Method Pack profile (`sa-method/1` / `sa-method@1`).
 *
 * Pure data and pure functions only: no file system, network or state-directory access. The profile is
 * the system-owned default; repository configuration may narrow or supplement it, never relax it.
 */

import { createHash } from 'node:crypto'

export const METHOD_PROTOCOL = 'sa-method/1'
export const METHOD_PROFILE = 'sa-method@1'
export const METHOD_MODES = Object.freeze(['enforce', 'shadow'])

const GLOBAL_METHOD_KEYS = new Set(['protocol', 'profile', 'mode'])
const REPO_METHOD_KEYS = new Set(['protocol', 'profile', 'paths', 'checks', 'risk', 'mode', 'scenarios', 'architecture', 'evidence'])
const METHOD_PATH_KEYS = new Set(['specs', 'dir', 'registry', 'evidence', 'architecture'])
const METHOD_CHECK_KEYS = new Set(['spec', 'trace', 'architecture', 'docs'])
const METHOD_RISK_KEYS = new Set(['highGlobs', 'mediumGlobs'])
const METHOD_SCENARIO_KEYS = new Set(['testGlobs'])
const METHOD_ARCHITECTURE_KEYS = new Set(['baseline', 'rules'])
const METHOD_ARCHITECTURE_RULE_KEYS = new Set(['id', 'from', 'allow', 'deny', 'message'])
const METHOD_EVIDENCE_KEYS = new Set(['dir'])
const DISABLED_CHECK_VALUES = new Set(['off', 'none', 'disabled', 'false', 'skip'])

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
    testGlobs: [],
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
  architecture: { baseline: '', rules: [] },
  evidence: { dir: '' },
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
 * A repository-relative path: non-empty, not absolute (POSIX or Windows), no drive prefix, no `..` segment and no
 * NUL byte. Shared by `repo.specs` save validation and `repo.method.paths`.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRepoRelativePath(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!text || text.includes('\0')) return false
  if (/^[a-zA-Z]:/.test(text) || /^[\\/]/.test(text)) return false
  return !text.split(/[\\/]/).includes('..')
}

/**
 * A repository-relative glob: like `isRepoRelativePath` but allows glob metacharacters and rejects backslash escapes
 * that could smuggle a `..` segment past the split.
 * @param {unknown} value
 * @returns {boolean}
 */
function isRepoRelativeGlob(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!text || text.includes('\0') || /[\r\n]/.test(text)) return false
  if (/^[a-zA-Z]:/.test(text) || /^[\\/]/.test(text) || text.includes('\\')) return false
  return !text.split('/').includes('..')
}

/**
 * Validate and normalise one glob list. Empty/duplicate entries are dropped unless strict, where they are reported.
 * @param {unknown} raw
 * @param {string} field
 * @param {boolean} strict
 * @param {Array<{ field: string, value: unknown, message: string }>} errors
 * @param {{ label?: string, max?: number }} [options]
 * @returns {string[] | undefined}
 */
function collectGlobs(raw, field, strict, errors, { label = '值', max = 200 } = {}) {
  if (!Array.isArray(raw)) {
    if (strict) errors.push({ field, value: raw, message: `${label}必须是字符串数组（当前值：${JSON.stringify(raw)}）` })
    return undefined
  }
  if (raw.length > max) {
    if (strict) errors.push({ field, value: raw, message: `${label}不能超过 ${max} 项（当前 ${raw.length} 项）` })
    return undefined
  }
  /** @type {string[]} */
  const out = []
  for (const [index, item] of raw.entries()) {
    if (!isRepoRelativeGlob(item)) {
      if (strict) {
        errors.push({
          field: `${field}[${index}]`,
          value: item,
          message: `${label}只能包含仓库内相对 glob（不能是绝对路径、含 ../反斜杠或换行；当前值：${JSON.stringify(item)}）`,
        })
      }
      continue
    }
    const glob = item.trim()
    if (!out.includes(glob)) out.push(glob)
  }
  return out
}

/**
 * Normalise one architecture rule: validate its DSL and derive a stable id when omitted.
 * @param {unknown} raw
 * @param {string} field
 * @param {boolean} strict
 * @param {Array<{ field: string, value: unknown, message: string }>} errors
 * @returns {any}
 */
function collectArchitectureRule(raw, field, strict, errors) {
  if (!isPlainObject(raw)) {
    if (strict) errors.push({ field, value: raw, message: `architecture 规则必须是对象（当前值：${JSON.stringify(raw)}）` })
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!METHOD_ARCHITECTURE_RULE_KEYS.has(key) && strict) {
      errors.push({
        field: `${field}.${key}`,
        value: raw[key],
        message: `architecture 规则含未知键：${key}（当前值：${JSON.stringify(raw[key])}）`,
      })
    }
  }
  /** @type {any} */
  const rule = {}
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || !raw.id.trim() || /[\r\n]/.test(raw.id) || raw.id.trim().length > 100) {
      if (strict) errors.push({ field: `${field}.id`, value: raw.id, message: `架构规则 id 必须是非空单行字符串且不超过 100 个字符` })
    } else rule.id = raw.id.trim()
  }
  const fromRaw = Array.isArray(raw.from) ? raw.from : [raw.from]
  const from = collectGlobs(fromRaw, `${field}.from`, strict, errors, { label: 'architecture 规则的 from ' })
  if (!from || from.length === 0) {
    if (strict && from && from.length === 0) {
      errors.push({ field: `${field}.from`, value: raw.from, message: 'architecture 规则的 from 不能为空' })
    }
  } else rule.from = Array.isArray(raw.from) ? from : from[0]
  for (const key of ['allow', 'deny']) {
    if (raw[key] === undefined) continue
    const globs = collectGlobs(raw[key], `${field}.${key}`, strict, errors, { label: `architecture 规则的 ${key} ` })
    if (globs === undefined) continue
    if (globs.length === 0) {
      if (strict) errors.push({ field: `${field}.${key}`, value: raw[key], message: `architecture 规则的 ${key} 不能为空` })
      continue
    }
    rule[key] = globs
  }
  if (strict && !rule.allow && !rule.deny) {
    errors.push({ field, value: raw, message: 'architecture 规则必须至少配置 allow 或 deny 之一' })
  }
  if (raw.message !== undefined) {
    if (typeof raw.message !== 'string' || !raw.message.trim() || /[\r\n]/.test(raw.message) || raw.message.trim().length > 500) {
      if (strict) errors.push({ field: `${field}.message`, value: raw.message, message: 'architecture 规则的 message 必须是非空单行字符串且不超过 500 个字符' })
    } else rule.message = raw.message.trim()
  }
  if (!rule.from || (!rule.allow && !rule.deny)) return undefined
  if (!rule.id) {
    const digest = createHash('sha256')
      .update(JSON.stringify({ from: rule.from, allow: rule.allow ?? [], deny: rule.deny ?? [] }))
      .digest('hex').slice(0, 10)
    rule.id = `arch-${digest}`
  }
  return rule
}

/**
 * Keep only valid override fields. In strict mode any unknown key or bad value is reported; in read mode unknown
 * keys and bad non-protocol/profile values are ignored (legacy files stay readable) while an unknown protocol/profile
 * is reported and preserved so probes fail closed.
 * @param {unknown} raw
 * @param {'global'|'repo'} scope
 * @param {string} field
 * @param {boolean} strict
 * @returns {{ value: any, errors: Array<{ field: string, value: unknown, message: string }> }}
 */
function collectMethodOverride(raw, scope, field, strict) {
  /** @type {Array<{ field: string, value: unknown, message: string }>} */
  const errors = []
  /** @type {PlainObject} */
  const out = {}
  if (!isPlainObject(raw)) {
    if (strict) {
      errors.push({
        field,
        value: raw,
        message: `方法配置必须是对象（当前值：${JSON.stringify(raw)}）`,
      })
    }
    return { value: undefined, errors }
  }
  const allowed = scope === 'global' ? GLOBAL_METHOD_KEYS : REPO_METHOD_KEYS
  for (const key of Object.keys(raw)) {
    const value = raw[key]
    if (!allowed.has(key)) {
      if (!strict) continue
      if (scope === 'global' && ['paths', 'checks', 'risk'].includes(key)) {
        errors.push({
          field: `${field}.${key}`,
          value,
          message: `全局 method 不支持 ${key}（仅仓库层可配置，当前值：${JSON.stringify(value)}）`,
        })
      } else {
        errors.push({
          field: `${field}.${key}`,
          value,
          message: `未知的 method 字段：${key}（当前值：${JSON.stringify(value)}）`,
        })
      }
      continue
    }
    if (key === 'protocol') {
      if (value !== METHOD_PROTOCOL) {
        errors.push({
          field: `${field}.protocol`,
          value,
          message: `未知的 protocol：${String(value)}（期望 ${METHOD_PROTOCOL}）`,
        })
        if (!strict) out.protocol = value
        continue
      }
      out.protocol = value
      continue
    }
    if (key === 'profile') {
      if (value !== METHOD_PROFILE) {
        errors.push({
          field: `${field}.profile`,
          value,
          message: `未知的 profile：${String(value)}（期望 ${METHOD_PROFILE}）`,
        })
        if (!strict) out.profile = value
        continue
      }
      out.profile = value
      continue
    }
    if (key === 'mode') {
      if (!METHOD_MODES.includes(value)) {
        if (strict) {
          errors.push({
            field: `${field}.mode`,
            value,
            message: `mode 只能是 ${METHOD_MODES.join(' 或 ')}（当前值：${String(value)}）`,
          })
        }
        continue
      }
      out.mode = value
      continue
    }
    if (key === 'paths') {
      if (!isPlainObject(value)) {
        if (strict) {
          errors.push({
            field: `${field}.paths`,
            value,
            message: `paths 必须是对象（当前值：${JSON.stringify(value)}）`,
          })
        }
        continue
      }
      /** @type {PlainObject} */
      const paths = {}
      let specsPath
      let dirPath
      for (const pathKey of Object.keys(value)) {
        const pathValue = value[pathKey]
        if (!METHOD_PATH_KEYS.has(pathKey)) {
          if (strict) {
            errors.push({
              field: `${field}.paths.${pathKey}`,
              value: pathValue,
              message: `paths 含未知键：${pathKey}（当前值：${JSON.stringify(pathValue)}）`,
            })
          }
          continue
        }
        if (!isRepoRelativePath(pathValue)) {
          if (strict) {
            errors.push({
              field: `${field}.paths.${pathKey}`,
              value: pathValue,
              message: `paths.${pathKey} 只能是仓库内的相对路径（不能是绝对路径或包含 ../当前值：${JSON.stringify(pathValue)}）`,
            })
          }
          continue
        }
        const text = pathValue.trim()
        if (pathKey === 'dir') dirPath = text
        else if (pathKey === 'specs') specsPath = text
        else paths[pathKey] = text
      }
      if (specsPath !== undefined && dirPath !== undefined && specsPath !== dirPath) {
        if (strict) {
          errors.push({
            field: `${field}.paths.dir`,
            value: value.dir,
            message: `paths.specs 与 paths.dir 不能同时指向不同目录（${specsPath} / ${dirPath}）`,
          })
        }
      } else if (specsPath === undefined && dirPath !== undefined) {
        specsPath = dirPath
      }
      if (specsPath !== undefined) paths.specs = specsPath
      if (Object.keys(paths).length || (strict && Object.keys(value).length === 0)) out.paths = paths
      continue
    }
    if (key === 'checks') {
      if (!isPlainObject(value)) {
        if (strict) {
          errors.push({
            field: `${field}.checks`,
            value,
            message: `checks 必须是对象（当前值：${JSON.stringify(value)}）`,
          })
        }
        continue
      }
      /** @type {PlainObject} */
      const checks = {}
      for (const checkKey of Object.keys(value)) {
        const checkValue = value[checkKey]
        if (!METHOD_CHECK_KEYS.has(checkKey)) {
          if (strict) {
            errors.push({
              field: `${field}.checks.${checkKey}`,
              value: checkValue,
              message: `checks 含未知键：${checkKey}（当前值：${JSON.stringify(checkValue)}）`,
            })
          }
          continue
        }
        if (typeof checkValue !== 'string' || !checkValue.trim() || /[\r\n]/.test(checkValue) || checkValue.trim().length > 500) {
          if (strict) {
            errors.push({
              field: `${field}.checks.${checkKey}`,
              value: checkValue,
              message: `checks.${checkKey} 必须是非空单行字符串且不超过 500 个字符（当前值：${JSON.stringify(checkValue)}）`,
            })
          }
          continue
        }
        const trimmed = checkValue.trim()
        if (DISABLED_CHECK_VALUES.has(trimmed.toLowerCase())) {
          if (strict) {
            errors.push({
              field: `${field}.checks.${checkKey}`,
              value: checkValue,
              message: `checks.${checkKey} 不能设为禁用值（当前值：${JSON.stringify(checkValue)}）；只能换成本仓库命令，不能关闭检查`,
            })
          }
          continue
        }
        if (trimmed.startsWith('builtin:') && trimmed !== `builtin:${checkKey}`) {
          if (strict) {
            errors.push({
              field: `${field}.checks.${checkKey}`,
              value: checkValue,
              message: `checks.${checkKey} 只能是 builtin:${checkKey} 或仓库命令（当前值：${JSON.stringify(checkValue)}）`,
            })
          }
          continue
        }
        checks[checkKey] = trimmed
      }
      if (Object.keys(checks).length || (strict && Object.keys(value).length === 0)) out.checks = checks
      continue
    }
    if (key === 'risk') {
      if (!isPlainObject(value)) {
        if (strict) {
          errors.push({
            field: `${field}.risk`,
            value,
            message: `risk 必须是对象（当前值：${JSON.stringify(value)}）`,
          })
        }
        continue
      }
      /** @type {PlainObject} */
      const risk = {}
      for (const riskKey of Object.keys(value)) {
        const riskValue = value[riskKey]
        if (!METHOD_RISK_KEYS.has(riskKey)) {
          if (strict) {
            errors.push({
              field: `${field}.risk.${riskKey}`,
              value: riskValue,
              message: `risk 含未知键：${riskKey}（当前值：${JSON.stringify(riskValue)}）`,
            })
          }
          continue
        }
        if (!Array.isArray(riskValue)) {
          if (strict) {
            errors.push({
              field: `${field}.risk.${riskKey}`,
              value: riskValue,
              message: `risk.${riskKey} 必须是字符串数组（当前值：${JSON.stringify(riskValue)}）`,
            })
          }
          continue
        }
        if (riskValue.length > 200) {
          if (strict) {
            errors.push({
              field: `${field}.risk.${riskKey}`,
              value: riskValue,
              message: `risk.${riskKey} 不能超过 200 项（当前 ${riskValue.length} 项）`,
            })
          }
          continue
        }
        /** @type {string[]} */
        const globs = []
        for (const [index, item] of riskValue.entries()) {
          if (typeof item !== 'string' || !item.trim() || /[\r\n]/.test(item)) {
            if (strict) {
              errors.push({
                field: `${field}.risk.${riskKey}[${index}]`,
                value: item,
                message: `risk.${riskKey} 只能包含非空单行字符串（当前值：${JSON.stringify(item)}）`,
              })
            }
            continue
          }
          const glob = item.trim()
          if (!globs.includes(glob)) globs.push(glob)
        }
        risk[riskKey] = globs
      }
      if (Object.keys(risk).length || (strict && Object.keys(value).length === 0)) out.risk = risk
      continue
    }
    if (key === 'scenarios') {
      if (!isPlainObject(value)) {
        if (strict) {
          errors.push({
            field: `${field}.scenarios`,
            value,
            message: `scenarios 必须是对象（当前值：${JSON.stringify(value)}）`,
          })
        }
        continue
      }
      /** @type {PlainObject} */
      const scenarios = {}
      for (const scenarioKey of Object.keys(value)) {
        const scenarioValue = value[scenarioKey]
        if (!METHOD_SCENARIO_KEYS.has(scenarioKey)) {
          if (strict) {
            errors.push({
              field: `${field}.scenarios.${scenarioKey}`,
              value: scenarioValue,
              message: `scenarios 含不允许覆盖的键：${scenarioKey}（仅 testGlobs 可配置；当前值：${JSON.stringify(scenarioValue)}）`,
            })
          }
          continue
        }
        const globs = collectGlobs(scenarioValue, `${field}.scenarios.testGlobs`, strict, errors,
          { label: 'scenarios.testGlobs ' })
        if (globs !== undefined) scenarios.testGlobs = globs
      }
      if (Object.keys(scenarios).length || (strict && Object.keys(value).length === 0)) out.scenarios = scenarios
      continue
    }
    if (key === 'architecture') {
      if (!isPlainObject(value)) {
        if (strict) {
          errors.push({
            field: `${field}.architecture`,
            value,
            message: `architecture 必须是对象（当前值：${JSON.stringify(value)}）`,
          })
        }
        continue
      }
      /** @type {PlainObject} */
      const architecture = {}
      for (const architectureKey of Object.keys(value)) {
        const architectureValue = value[architectureKey]
        if (!METHOD_ARCHITECTURE_KEYS.has(architectureKey)) {
          if (strict) {
            errors.push({
              field: `${field}.architecture.${architectureKey}`,
              value: architectureValue,
              message: `architecture 含未知键：${architectureKey}（当前值：${JSON.stringify(architectureValue)}）`,
            })
          }
          continue
        }
        if (architectureKey === 'baseline') {
          if (!isRepoRelativePath(architectureValue)) {
            if (strict) {
              errors.push({
                field: `${field}.architecture.baseline`,
                value: architectureValue,
                message: `architecture.baseline 只能是仓库内的相对路径（不能是绝对路径或包含 ../当前值：${JSON.stringify(architectureValue)}）`,
              })
            }
            continue
          }
          architecture.baseline = architectureValue.trim()
          continue
        }
        if (!Array.isArray(architectureValue)) {
          if (strict) {
            errors.push({
              field: `${field}.architecture.rules`,
              value: architectureValue,
              message: `architecture.rules 必须是数组（当前值：${JSON.stringify(architectureValue)}）`,
            })
          }
          continue
        }
        if (architectureValue.length > 100) {
          if (strict) {
            errors.push({
              field: `${field}.architecture.rules`,
              value: architectureValue,
              message: `architecture.rules 不能超过 100 条（当前 ${architectureValue.length} 条）`,
            })
          }
          continue
        }
        /** @type {any[]} */
        const rules = []
        const seenIds = new Set()
        for (const [index, item] of architectureValue.entries()) {
          const rule = collectArchitectureRule(item, `${field}.architecture.rules[${index}]`, strict, errors)
          if (!rule) continue
          if (seenIds.has(rule.id)) {
            if (strict) {
              errors.push({
                field: `${field}.architecture.rules[${index}].id`,
                value: rule.id,
                message: `architecture 规则 id 重复：${rule.id}`,
              })
            }
            continue
          }
          seenIds.add(rule.id)
          rules.push(rule)
        }
        if (rules.length || (strict && architectureValue.length === 0)) architecture.rules = rules
      }
      if (Object.keys(architecture).length || (strict && Object.keys(value).length === 0)) out.architecture = architecture
      continue
    }
    if (key === 'evidence') {
      if (!isPlainObject(value)) {
        if (strict) {
          errors.push({
            field: `${field}.evidence`,
            value,
            message: `evidence 必须是对象（当前值：${JSON.stringify(value)}）`,
          })
        }
        continue
      }
      /** @type {PlainObject} */
      const evidence = {}
      for (const evidenceKey of Object.keys(value)) {
        const evidenceValue = value[evidenceKey]
        if (!METHOD_EVIDENCE_KEYS.has(evidenceKey)) {
          if (strict) {
            errors.push({
              field: `${field}.evidence.${evidenceKey}`,
              value: evidenceValue,
              message: `evidence 含未知键：${evidenceKey}（当前值：${JSON.stringify(evidenceValue)}）`,
            })
          }
          continue
        }
        if (!isRepoRelativePath(evidenceValue)) {
          if (strict) {
            errors.push({
              field: `${field}.evidence.dir`,
              value: evidenceValue,
              message: `evidence.dir 只能是仓库内的相对路径（不能是绝对路径或包含 ../当前值：${JSON.stringify(evidenceValue)}）`,
            })
          }
          continue
        }
        evidence.dir = evidenceValue.trim()
      }
      if (Object.keys(evidence).length || (strict && Object.keys(value).length === 0)) out.evidence = evidence
      continue
    }
  }
  // Cross-field conflicts: the new `architecture`/`evidence` blocks and their legacy `paths.*` aliases must agree.
  if (isPlainObject(out.paths) && isPlainObject(out.architecture)
    && typeof out.paths.architecture === 'string' && typeof out.architecture.baseline === 'string'
    && out.paths.architecture !== out.architecture.baseline) {
    if (strict) {
      errors.push({
        field: `${field}.architecture.baseline`,
        value: out.architecture.baseline,
        message: `architecture.baseline 与 paths.architecture 不能同时指向不同文件（${out.architecture.baseline} / ${out.paths.architecture}）`,
      })
    }
  }
  if (isPlainObject(out.paths) && isPlainObject(out.evidence)
    && typeof out.paths.evidence === 'string' && typeof out.evidence.dir === 'string'
    && out.paths.evidence !== out.evidence.dir) {
    if (strict) {
      errors.push({
        field: `${field}.evidence.dir`,
        value: out.evidence.dir,
        message: `evidence.dir 与 paths.evidence 不能同时指向不同目录（${out.evidence.dir} / ${out.paths.evidence}）`,
      })
    }
  }
  return { value: out, errors }
}

/**
 * Strict save-time validation/normalisation of a global or repository method override.
 * @param {unknown} value
 * @param {{ scope?: 'global'|'repo', field?: string }} [options]
 * @returns {{ ok: true, value: any } | { ok: false, errors: Array<{ field: string, value: unknown, message: string }> }}
 */
export function validateMethodOverride(value, { scope = 'repo', field = 'method' } = {}) {
  const { value: normalized, errors } = collectMethodOverride(value, scope, field, true)
  if (errors.length) return { ok: false, errors }
  return { ok: true, value: normalized ?? {} }
}

/**
 * Lenient read-time normalisation of a method override. Unknown keys and malformed path/check/risk values are
 * dropped so old files stay loadable; an unknown protocol/profile is kept and reported for probe fail-closed.
 * @param {unknown} value
 * @param {{ scope?: 'global'|'repo', field?: string }} [options]
 * @returns {{ value: any, errors: Array<{ field: string, value: unknown, message: string }> }}
 */
export function normalizeMethodOverrideRead(value, { scope = 'repo', field = 'method' } = {}) {
  if (value === undefined) return { value: undefined, errors: [] }
  return collectMethodOverride(value, scope, field, false)
}

/**
 * Read-time normalisation of the global `live.json method` block: fills defaults and keeps unknown protocol/profile
 * values visible for diagnosis while reporting them.
 * @param {unknown} raw
 * @returns {{ value: { profile: string, mode: string, [key: string]: any }, errors: Array<{ field: string, value: unknown, message: string }> }}
 */
export function normalizeGlobalMethod(raw) {
  const base = { profile: METHOD_PROFILE, mode: 'enforce' }
  if (raw === undefined) return { value: base, errors: [] }
  const parsed = normalizeMethodOverrideRead(raw, { scope: 'global', field: 'method' })
  return {
    value: { ...base, ...(isPlainObject(parsed.value) ? parsed.value : {}) },
    errors: parsed.errors,
  }
}

/**
 * Resolve the effective method for a repository: system hard constraints > repo.method > global method > built-in
 * defaults. Unknown override fields are dropped; `specs` follows the repository's normalised `repo.specs` (explicit
 * `null` stays `null`) and maps the effective spec dir/registry.
 * @param {{ global?: unknown, repo?: unknown, specs?: any }} [input]
 * @returns {any}
 */
export function resolveEffectiveMethod({ global, repo, specs } = {}) {
  const globalValue = normalizeMethodOverrideRead(global, { scope: 'global', field: 'method' }).value
  const repoValue = normalizeMethodOverrideRead(repo, { scope: 'repo', field: 'repos.method' }).value
  const g = isPlainObject(globalValue) ? globalValue : {}
  const r = isPlainObject(repoValue) ? repoValue : {}
  const pickProfile = value => (value === METHOD_PROFILE ? value : undefined)
  const pickMode = value => (METHOD_MODES.includes(value) ? value : undefined)
  const profile = pickProfile(r.profile) ?? pickProfile(g.profile) ?? METHOD_PROFILE
  const mode = pickMode(r.mode) ?? pickMode(g.mode) ?? 'enforce'
  const method = mergeConfig(METHOD, {})
  method.protocol = METHOD_PROTOCOL
  method.profile = profile
  method.mode = mode
  const repoPaths = isPlainObject(r.paths) ? r.paths : {}
  if (specs === null) {
    method.specs = null
  } else {
    const kind = specs?.kind === 'spec-v1' ? 'spec-v1' : 'ac-table'
    const defaultDir = kind === 'spec-v1' ? METHOD.specs.dir : 'docs/specs/use-cases'
    const specsPath = typeof specs?.path === 'string' && specs.path.trim() ? specs.path.trim() : undefined
    const dir = typeof repoPaths.specs === 'string' && repoPaths.specs ? repoPaths.specs : (specsPath ?? defaultDir)
    if (kind === 'spec-v1') {
      const specsRegistry = typeof specs?.registry === 'string' && specs.registry.trim() ? specs.registry.trim() : undefined
      const registry = typeof repoPaths.registry === 'string' && repoPaths.registry
        ? repoPaths.registry : (specsRegistry ?? METHOD.specs.registry)
      method.specs = { kind: 'spec-v1', dir, registry }
    } else {
      method.specs = { kind: 'ac-table', dir }
    }
  }
  if (isPlainObject(r.checks)) method.checks = { ...METHOD.checks, ...r.checks }
  if (isPlainObject(r.risk)) {
    method.risk = {
      highGlobs: Array.isArray(r.risk.highGlobs) ? [...r.risk.highGlobs] : [...METHOD.risk.highGlobs],
      mediumGlobs: Array.isArray(r.risk.mediumGlobs) ? [...r.risk.mediumGlobs] : [...METHOD.risk.mediumGlobs],
    }
  }
  const repoScenarios = isPlainObject(r.scenarios) ? r.scenarios : {}
  const repoPathsValue = isPlainObject(r.paths) ? r.paths : {}
  const repoArchitecture = isPlainObject(r.architecture) ? r.architecture : {}
  const repoEvidence = isPlainObject(r.evidence) ? r.evidence : {}
  method.scenarios = {
    ...cloneValue(METHOD.scenarios),
    testGlobs: Array.isArray(repoScenarios.testGlobs) ? [...repoScenarios.testGlobs] : [],
  }
  const baseline = typeof repoArchitecture.baseline === 'string' && repoArchitecture.baseline
    ? repoArchitecture.baseline
    : (typeof repoPathsValue.architecture === 'string' ? repoPathsValue.architecture : '')
  method.architecture = {
    baseline,
    rules: Array.isArray(repoArchitecture.rules) ? cloneValue(repoArchitecture.rules) : [],
  }
  const evidenceDir = typeof repoEvidence.dir === 'string' && repoEvidence.dir
    ? repoEvidence.dir
    : (typeof repoPathsValue.evidence === 'string' ? repoPathsValue.evidence : '')
  method.evidence = { dir: evidenceDir }
  // System hard constraints are never relaxed by a method override.
  method.protocol = METHOD_PROTOCOL
  method.review = cloneValue(METHOD.review)
  method.autonomy = cloneValue(METHOD.autonomy)
  return method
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
