import { homedir } from 'node:os'
import { profile, writeScope } from './ebs-profile.js'
import { existsSync, lstatSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export function uatEnvFile(repoRoot) {
  return resolve(process.env.EBS_ENV_FILE || join(repoRoot, profile.environmentFile))
}

const accounts = new Set(profile.accounts)

// Only accept references in new grants. Never include rejected values in an error response.
export function safeUatRefs(input) {
  const data = input.testDataRef ?? ''
  if (typeof data !== 'string' || [input.accountRefs, input.acIds, input.allowedActions].some(list =>
    list != null && (!Array.isArray(list) || list.some(value => typeof value !== 'string')))) return false
  if (input.testIds != null && (!Array.isArray(input.testIds) || input.testIds.length > 30 ||
    input.testIds.some(id => typeof id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(id)))) return false
  return (!input.environment || input.environment === 'uat')
    && (input.accountRefs ?? []).every(ref => accounts.has(ref))
    && (input.acIds ?? []).every(id => /^AC-[A-Z0-9_-]+$/i.test(id))
    && (input.allowedActions ?? []).every(action => ['read-only-verification', 'cux-test-write', 'business-uat', 'prepare-samples'].includes(action))
    && (!input.allowedActions?.includes('prepare-samples') || input.allowedActions.includes('business-uat'))
    && (!data || (/^[\p{L}\p{N}_-][\p{L}\p{N}._/-]{0,199}$/u.test(data)
      && !data.includes('..') && !/eyJ[\w-]{10,}\.|(?:password|bearer|token|secret|cookie|authorization)[_.-]/i.test(data)))
}

// Static intake only. Never execute code from a draft or expose credentials to the browser.
export function uatPreflight({ repo, permissions, environment, acIds = [] }) {
  const blockers = []
  const warnings = []
  if (repo?.id === 'ml-ebs' && acIds.length) {
    if (permissions && !safeUatRefs(permissions)) blockers.push('本地 UAT 仅接受指定角色账号和脱敏测试数据引用')
    const refs = Array.isArray(permissions?.accountRefs)
      ? permissions.accountRefs.filter(s => typeof s === 'string' && s.trim() && !/<[^>]*>/.test(s)) : []
    if (permissions?.enabled !== true || environment !== 'uat' || permissions.environment !== environment)
      blockers.push('需要本目标明确授权的 UAT 环境')
    if (!Array.isArray(permissions?.acIds) || acIds.some(id => !permissions.acIds.includes(id)))
      blockers.push('测试授权未覆盖全部 UAT AC')
    if (Array.isArray(permissions?.allowedActions) && permissions.allowedActions.includes('business-uat')) {
      if (!existsSync(join(homedir(), '.dsh/superagent/ml-ebs-uat.sha256'))) blockers.push('未配置面板 UAT 数据库与 CAS 地址摘要')
      if (!repo.workflow?.execution?.resources?.credentials?.includes('0001911') ||
          !repo.workflow?.execution?.resources?.credentials?.includes('admin')) blockers.push('仓库缺少业务 UAT 账号资源')
      if (permissions.allowedActions.includes('cux-test-write') || (!Array.isArray(permissions.acIds) || permissions.acIds.some(id => !acIds.includes(id))))
        blockers.push('业务 UAT 仅限本次 AC，不与 CUX 限定模式混用')
      if (!refs.includes('business:0001911') || !refs.includes('admin:admin')) blockers.push('业务 UAT 需要两个现有账号')
    }
    if (!refs.length) blockers.push('缺少测试账号引用')
    if (!String(permissions?.testDataRef ?? '').trim() || /<[^>]*>/.test(permissions.testDataRef))
      blockers.push('缺少专用测试数据引用')
    if (Array.isArray(permissions?.allowedActions) && permissions.allowedActions.includes('cux-test-write')
      && (!Array.isArray(permissions.acIds) || !writeScope(permissions.acIds))) blockers.push('CUX 写授权仅允许同一业务范围的 AC')
    if (permissions?.allowedActions?.includes?.('cux-test-write') && Array.isArray(permissions.acIds)
      && permissions.acIds.some(id => !acIds.includes(id))) blockers.push('CUX 写授权不得超出验收范围')
    if (acIds.includes('AC-IMPORT-016')) {
      for (const role of ['business', 'audit', 'admin', 'unauthorized']) {
        if (!refs.some(ref => ref.startsWith(role + ':') && ref.slice(role.length + 1).trim()))
          blockers.push('缺少角色引用 ' + role)
      }
      if (!Array.isArray(permissions?.allowedActions) || !permissions.allowedActions.some(a => ['business-uat','cux-test-write'].includes(a)))
        blockers.push('缺少专用 CUX 写入授权')
    }
    if (typeof repo.repo !== 'string' || !isAbsolute(repo.repo)) blockers.push('需要配置 ml-ebs 仓库绝对路径')
    else {
      try {
        if (!lstatSync(join(repo.repo, 'scripts/dev.sh')).isFile()) blockers.push('启动脚本必须是普通文件')
      } catch { blockers.push('缺少或无法读取 scripts/dev.sh') }
      if (!existsSync(uatEnvFile(repo.repo))) warnings.push('未发现环境文件，启动前需配置 EBS_ENV_FILE 或仓库 .env')
    }
  }
  return { ok: !blockers.length, blockers, warnings }
}
