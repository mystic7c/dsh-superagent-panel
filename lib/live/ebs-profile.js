import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

export const launcher = fileURLToPath(new URL('../../adapters/ml-ebs/local_uat.py', import.meta.url))
export const profile = JSON.parse(readFileSync(new URL('../../adapters/ml-ebs/profile.json', import.meta.url), 'utf8'))
export function writeScope(ids) {
  const scopes = new Set(ids?.map(id => {
    if (/^AC-AR-INV-001-(?:H|E|INV)-\d+$/.test(id)) return 'import'
    if (/^AC-AR-INV-002-(?:H|E|INV)-\d+$/.test(id)) return 'invoices'
    if (/^AC-AR-RCPT-001-(?:H|E|INV)-\d+$/.test(id)) return 'receipts'
    if (/^AC-(?:AP-)?IMPORT-|^AC-AR-INV-00[1-9]$/.test(id)) return 'import'
    if (/^AC-AR-RCPT-\d+$/.test(id)) return 'receipts'
    if (/^AC-AR-INV-\d+$/.test(id)) return 'invoices'
    return ''
  }))
  return scopes.size === 1 ? [...scopes][0] : ''
}

export function launchOptions(grant) {
  return { backendPort: profile.backendPort, frontendPort: profile.frontendPort,
    managed: grant?.enabled === true && grant.allowedActions?.includes('cux-test-write') ? writeScope(grant.acIds) || 'read' : 'read',
    testIds: grant?.testIds ?? [],
    check: grant?.acIds?.map(id => profile.checks[id]).find(Boolean) || 'health' }
}

// A repository template is a proposal. Adoption is still governed by the collaboration policy.
export function fixedPlan(goal) {
  if (goal.acceptanceOnly || !profile.fixedTeam || goal.repo !== 'ml-ebs' || !goal.workflowRef || goal.uatPermissions?.enabled !== true) return null
  return { title: '标准开发与本地验收', requestId: 'fixed-team-' + goal.id,
    tasks: [
      {"key": "draft-requirements", "nodeId": "draft-requirements", "taskRole": "draft-requirements", "title": "需求分析", "description": "核对范围与逐项验收条件", "roleId": "role-builtin-investigator", "dependsOn": [], "requiredOutputs": ["report"]},
      {"key": "design-solution", "nodeId": "design-solution", "taskRole": "design-solution", "title": "方案设计", "description": "分析影响和测试方案", "roleId": "role-builtin-investigator", "dependsOn": ["draft-requirements"], "requiredOutputs": ["report"]},
      {"key": "implement", "nodeId": "implement", "taskRole": "implement", "title": "开发与回归", "description": "按契约开发并运行回归测试", "roleId": "role-builtin-implementer", "dependsOn": ["design-solution"], "requiredOutputs": ["change"]},
      {"key": "review", "nodeId": "review", "taskRole": "review-code", "title": "独立评审", "description": "独立检查变更与回归证据", "roleId": "role-builtin-reviewer", "dependsOn": ["implement"], "requiredOutputs": ["report"]},
      {"key": "local-uat", "nodeId": "local-uat", "taskRole": "local-uat", "title": "独立本地验收", "description": "按授权逐 AC 验证并保存脱敏证据", "roleId": "role-builtin-local-uat", "dependsOn": ["review"], "requiredOutputs": ["report"]}
    ] }
}
