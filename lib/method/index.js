/**
 * Unified exports for the built-in Method Pack (`sa-method/1`).
 */
export {
  METHOD_PROTOCOL,
  METHOD_PROFILE,
  METHOD_MODES,
  METHOD,
  isRepoRelativePath,
  validateMethodConfig,
  validateMethodOverride,
  normalizeMethodOverrideRead,
  normalizeGlobalMethod,
  resolveEffectiveMethod,
} from './sa-method.v1.js'
export { checkSpec, checkTrace, checkArchitecture, checkDocs } from './check.js'
