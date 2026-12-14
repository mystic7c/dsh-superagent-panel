import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GoalStore } from './goals.js'

const here = dirname(fileURLToPath(import.meta.url))

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001 AC-ORD-002 AC-ORD-003 AC-ORD-004 AC-ORD-005',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
  '| AC-ORD-002 | 库存校验 | 缺货 | 点击 | 提示缺货 | 单测 |',
  '| AC-ORD-003 | 接口签名 | 接口 | 调用 | 返回 200 | 契约 |',
  '| AC-ORD-004 | UAT 走查 | 环境 | 操作 | 可用 | UAT |',
  '| AC-ORD-005 | 人工确认 | 现场 | 验收 | 通过 | 人工 |',
].join('\n')

async function fixture({ withSpec = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'goals-i18n-'))
  if (withSpec) {
    await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
    await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  }
  const stateDir = join(root, 'state')
  const store = new GoalStore({ stateDir })
  await mkdir(join(stateDir, 'artifacts'), { recursive: true })
  await writeFile(join(stateDir, 'artifacts', 'gates.log'), 'all gates passed\n')
  await store.load()
  const config = { repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'] }], defaultRepo: 'web' }
  return { root, store, config, stateDir }
}

const draft = (store, overrides = {}) => store.addDraft({
  objective: '把下单流程收敛到可部署', repo: 'web', env: 'uat', scope: [], ...overrides,
}, { repos: [{ id: 'web' }] })

function parseDictionary(source) {
  const dict = new Map()
  const re = /^\s*"(goals\.[a-z0-9.-]+)": \[(.*)\],?\s*$/
  for (const line of source.split('\n')) {
    const match = line.match(re)
    if (!match) continue
    const pair = JSON.parse(`[${match[2]}]`)
    assert.equal(pair.length, 2, `${match[1]} must have zh and en`)
    dict.set(match[1], { zh: pair[0], en: pair[1] })
  }
  return dict
}

function placeholders(text) {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(match => match[1]).sort()
}

function valuesKeys(line) {
  const marker = line.indexOf('values:')
  if (marker < 0) return []
  const start = line.indexOf('{', marker)
  if (start < 0) return []
  let depth = 0, quote = null, end = -1
  for (let i = start; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) { end = i; break } }
  }
  assert.notEqual(end, -1, `unterminated values in: ${line}`)
  const body = line.slice(start + 1, end)
  const parts = []
  let current = '', inner = 0, inQuote = null
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (inQuote) {
      current += ch
      if (ch === '\\') { current += body[++i] ?? ''; continue }
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { inQuote = ch; current += ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') inner++
    else if (ch === ')' || ch === ']' || ch === '}') inner--
    if (ch === ',' && inner === 0) { parts.push(current); current = ''; continue }
    current += ch
  }
  if (current.trim()) parts.push(current)
  return parts.map(part => {
    const trimmed = part.trim()
    const colon = trimmed.indexOf(':')
    const key = colon >= 0 ? trimmed.slice(0, colon).trim() : trimmed
    assert.match(key, /^[a-zA-Z_$][\w$]*$/, `unexpected values key in: ${line}`)
    return key
  }).sort()
}

async function assertGoalError(promise, { status, message, code, values, noValues = false }) {
  const error = await promise.then(
    () => assert.fail(`expected ${code} rejection`),
    caught => caught,
  )
  assert.equal(error.httpStatus, status, `${code} status`)
  if (typeof message === 'function') assert.equal(error.message, message(error), `${code} message`)
  else assert.equal(error.message, message, `${code} message`)
  assert.equal(error.i18n?.code, code, `${code} code`)
  if (noValues) assert.equal(error.i18n?.values, undefined, `${code} should not carry values`)
  if (values !== undefined) assert.deepEqual(error.i18n?.values, values, `${code} values`)
  return error
}

test('goals.* twins cover every Host goalError site and match the bilingual dictionary', async () => {
  const host = await readFile(join(here, 'goals.js'), 'utf8')
  const dictionary = parseDictionary(await readFile(join(here, '../../client/src/i18n.js'), 'utf8'))
  const hostCodes = new Set([...host.matchAll(/code:\s*'(goals\.[a-z0-9.-]+)'/g)].map(match => match[1]))
  assert.ok(hostCodes.size > 100, `expected full goals.* coverage, got ${hostCodes.size}`)
  assert.deepEqual([...hostCodes].filter(code => !dictionary.has(code)), [], 'Host codes missing in client dictionary')
  assert.deepEqual([...dictionary.keys()].filter(code => !hostCodes.has(code)), [], 'dictionary codes not produced by Host')
  for (const [code, pair] of dictionary) {
    assert.ok(pair.zh.trim(), `${code} zh`)
    assert.ok(pair.en.trim(), `${code} en`)
    assert.deepEqual(placeholders(pair.zh), placeholders(pair.en), `${code} zh/en placeholders differ`)
    assert.ok(!/\$\{/.test(pair.zh), `${code} zh must not contain JS interpolation`)
  }
  const lines = host.split('\n')
  for (const [index, line] of lines.entries()) {
    const lineNo = index + 1
    if (line.includes('throw goalError(') && !line.includes('goalError(status, message')) {
      assert.match(line, /code:\s*'goals\./, `goalError call at goals.js:${lineNo} lacks goals.* twin`)
    }
    if (/^\s+[a-z'-]+: \[\d{3}, /.test(line)) {
      assert.match(line, /code:\s*'goals\./, `waiver rejection table at goals.js:${lineNo} lacks goals.* twin`)
    }
    const direct = line.match(/goalError\(\d+, (`[^`]*`|'[^']*'), \{ code: '(goals\.[a-z0-9.-]+)'/)
    const table = line.match(/\[\d{3}, (`[^`]*`|'[^']*'), \{ code: '(goals\.[a-z0-9.-]+)'/)
    const match = direct ?? table
    if (match) {
      const rawMessage = match[1].slice(1, -1)
      const code = match[2]
      const pair = dictionary.get(code)
      assert.ok(pair, `dictionary missing ${code} at goals.js:${lineNo}`)
      const zhSkeleton = pair.zh.replace(/\{[a-zA-Z0-9_]+\}/g, '{}')
      const messageSkeleton = rawMessage.replace(/\$\{[^{}]*\}/g, '{}')
      assert.equal(zhSkeleton, messageSkeleton, `zh must preserve original message at goals.js:${lineNo}`)
      assert.deepEqual(placeholders(pair.zh), valuesKeys(line), `values keys mismatch at goals.js:${lineNo}`)
    }
  }
})

test('goal lifecycle errors keep original Chinese and expose stable goals.* twins', async (t) => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  await assertGoalError(store.addDraft({ objective: 'x', repo: 'web' }, config), {
    status: 400, message: '目标描述需要 2 到 500 个字符', code: 'goals.objective-length', noValues: true,
  })
  await assertGoalError(store.addDraft({ objective: '有效目标', repo: 'nope' }, config), {
    status: 400, message: '未知仓库：nope', code: 'goals.repo-unknown', values: { repo: 'nope' },
  })
  const badTemplateConfig = { repos: [{ id: 'web', workflow: { enabled: true, template: 'no-such-template' } }] }
  const templateError = await assertGoalError(store.addDraft({ objective: '有效目标', repo: 'web' }, badTemplateConfig), {
    status: 400, message: error => `仓库 web：${error.i18n.values.detail}`,
    code: 'goals.repo-template-invalid',
  })
  assert.ok(templateError.i18n.values.detail.length > 0)
  assert.equal(templateError.i18n.values.repo, 'web')
  await assertGoalError(store.open(null, config), {
    status: 400, message: '缺少目标草稿', code: 'goals.draft-missing', noValues: true,
  })
  await assertGoalError(store.noteDraftCorrection('missing', ''), {
    status: 400, message: '纠偏内容不能为空', code: 'goals.correction-empty', noValues: true,
  })
  await assertGoalError(store.noteDraftCorrection('missing', '修改'), {
    status: 404, message: '未知目标草案：missing', code: 'goals.draft-unknown', values: { key: 'missing' },
  })
  const goal = await store.open(await draft(store), config)
  await assertGoalError(store.promote(goal.id), {
    status: 409, message: '只有排队中的目标可以开始', code: 'goals.start-not-queued', noValues: true,
  })
  await assertGoalError(store.cancel(goal.id), {
    status: 409, message: '只有排队中的目标可以取消；进行中的目标请先停止', code: 'goals.cancel-not-queued', noValues: true,
  })
  for (const method of ['promote', 'cancel', 'stop', 'close']) {
    const error = await assertGoalError(store[method]('G-999999'), {
      status: 404, message: '未知目标：G-999999', code: 'goals.goal-unknown', values: { id: 'G-999999' },
    })
    assert.equal(error.message, '未知目标：G-999999')
  }
  await assertGoalError(store.setRange('G-999999', {}, config), {
    status: 404, message: '未知目标：G-999999', code: 'goals.goal-unknown', values: { id: 'G-999999' },
  })
  await store.atomic(state => { state.goals.find(item => item.id === goal.id).state = 'done' })
  await assertGoalError(store.stop(goal.id), {
    status: 409, message: '目标已收口，不能再叫停。', code: 'goals.stop-done', noValues: true,
  })
})

test('workflow goal action errors expose twins and preserve wrapper details', async (t) => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const plain = await store.open(await draft(store, { objective: '普通目标' }), config)
  await assertGoalError(store.waiveWorkflowUsage(plain, { reservationId: 'r1', reason: '原因' }), {
    status: 409, message: '这个目标不是工作流目标', code: 'goals.goal-not-workflow', noValues: true,
  })
  await assertGoalError(store.requestAcEvidence(plain.id, { acId: 'AC-ORD-001', note: '补证', requestId: 'req-0' }), {
    status: 409, message: '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
    code: 'goals.goal-not-workflow-hint', noValues: true,
  })
  const goal = await store.open(await draft(store, { objective: '工作流目标' }), wfConfig)
  const nodeId = 'confirm-target'

  await assertGoalError(store.workflowNodeAction(goal, { nodeId: 'missing', action: 'retry' }), {
    status: 404, message: `目标 ${goal.id} 没有节点 missing`, code: 'goals.node-unknown',
    values: { goal: goal.id, nodeId: 'missing' },
  })
  await assertGoalError(store.workflowNodeAction(goal, { nodeId, action: 'bogus' }), {
    status: 400, message: '未知节点动作：bogus（只能是 retry / assign）', code: 'goals.node-action-invalid',
    values: { action: 'bogus' },
  })
  await assertGoalError(store.workflowNodeAction(goal, { nodeId, action: 'retry', expectedRevision: 99 }), {
    status: 409, message: '契约修订已变（当前 r1）：请刷新后再操作',
    code: 'goals.contract-revision-changed-action', values: { revision: 1 },
  })
  await assertGoalError(store.workflowNodeAction(goal, { nodeId, action: 'retry', expectedTarget: 'other' }), {
    status: 409, message: '被测版本已变（当前 未确认）：请刷新后再操作',
    code: 'goals.workflow-target-unconfirmed-action', noValues: true,
  })
  await assertGoalError(store.resolveWorkflowFinding(goal, { findingId: 'f-missing' }), {
    status: 404, message: `目标 ${goal.id} 没有 finding f-missing`, code: 'goals.finding-unknown',
    values: { goal: goal.id, findingId: 'f-missing' },
  })
  await assertGoalError(store.waiveWorkflowUsage(goal, { reservationId: '', reason: '原因' }), {
    status: 400, message: 'reservationId 不能为空', code: 'goals.reservation-id-required', noValues: true,
  })
  await assertGoalError(store.waiveWorkflowUsage(goal, { reservationId: 'r1', reason: '' }), {
    status: 400, message: '豁免要写明原因', code: 'goals.waiver-reason-required', noValues: true,
  })
  await assertGoalError(store.waiveWorkflowUsage(goal, { reservationId: 'r1', reason: '原因' }), {
    status: 404, message: `目标 ${goal.id} 没有预留 r1`, code: 'goals.reservation-unknown',
    values: { goal: goal.id, id: 'r1' },
  })
  await assertGoalError(store.bindWorkflowCandidate(goal, { candidate: 'abc1234' }), {
    status: 409, message: '先确认契约范围，再绑定候选', code: 'goals.bind-needs-confirm', noValues: true,
  })

  await assertGoalError(store.confirmWorkflowTarget(goal, { target: 'abc1234', expectedRevision: 99 }), {
    status: 409, message: '契约修订已变（当前 r1）：请刷新后再确认',
    code: 'goals.contract-revision-changed-confirm', values: { revision: 1 },
  })
  await assertGoalError(store.confirmWorkflowTarget(goal, { target: 'abc1234', expectedTarget: 'other' }), {
    status: 409, message: '候选已变：请刷新后重新核对再确认', code: 'goals.candidate-changed-confirm', noValues: true,
  })
  await assertGoalError(store.confirmWorkflowTarget(goal, { target: '' }), {
    status: 400, message: '确认时要写明目标版本（提交 SHA 或部署标识）', code: 'goals.target-required-confirm', noValues: true,
  })
  await assertGoalError(store.requestAcEvidence(goal, { acId: 'AC-ORD-001', note: '补证', requestId: 'req-1', expectedRevision: 99 }), {
    status: 409, message: '契约修订已变（当前 r1）：请刷新后再请求补证',
    code: 'goals.contract-revision-changed-evidence', values: { revision: 1 },
  })
  await assertGoalError(store.requestAcEvidence(goal, { acId: 'AC-ORD-001', note: '补证', requestId: 'req-1', expectedRevision: 1, expectedTarget: 'other' }), {
    status: 409, message: '被测版本已变（当前 未确认）：请刷新后再请求补证',
    code: 'goals.workflow-target-unconfirmed-evidence', noValues: true,
  })
  await assertGoalError(store.requestAcEvidence('G-999999', { acId: 'AC-ORD-001', note: '补证', requestId: 'req-1' }), {
    status: 404, message: '未知目标：G-999999', code: 'goals.goal-unknown', values: { id: 'G-999999' },
  })
  await assertGoalError(store.requestAcEvidence(goal, { acId: '', note: '补证', requestId: 'req-1' }), {
    status: 400, message: 'acId 不能为空', code: 'goals.ac-id-required', noValues: true,
  })
  await assertGoalError(store.requestAcEvidence(goal, { acId: 'AC-ORD-001', note: '', requestId: 'req-1' }), {
    status: 400, message: '补证说明不能为空', code: 'goals.evidence-note-required', noValues: true,
  })
  await assertGoalError(store.requestAcEvidence(goal, { acId: 'AC-ORD-001', note: '补证', requestId: '' }), {
    status: 400, message: 'requestId 不能为空', code: 'goals.evidence-request-id-required', noValues: true,
  })

  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  const contract = (await store.workflowFor(goal)).ensureLoaded().contract
  assert.equal(contract.target, 'abc1234')
  await assertGoalError(store.workflowNodeAction(goal, { nodeId, action: 'retry', expectedTarget: 'other' }), {
    status: 409, message: '被测版本已变（当前 abc1234）：请刷新后再操作',
    code: 'goals.workflow-target-changed-action', values: { target: 'abc1234' },
  })
  await assertGoalError(store.bindWorkflowCandidate(goal, { candidate: 'abc1234', expectedRevision: contract.revision + 1 }), {
    status: 409, message: `契约修订已变（当前 r${contract.revision}）：请刷新后再绑定`,
    code: 'goals.contract-revision-changed-bind', values: { revision: contract.revision },
  })
  await assertGoalError(store.bindWorkflowCandidate(goal, { candidate: 'not-a-sha', expectedRevision: contract.revision }), {
    status: 400, message: '候选要写提交 SHA', code: 'goals.candidate-sha-invalid', noValues: true,
  })
  await assertGoalError(store.requestAcEvidence(goal, {
    acId: 'AC-ORD-001', note: '补证', requestId: 'req-2', expectedRevision: contract.revision, expectedTarget: 'other',
  }), {
    status: 409, message: '被测版本已变（当前 abc1234）：请刷新后再请求补证',
    code: 'goals.workflow-target-changed-evidence', values: { target: 'abc1234' },
  })
  await assertGoalError(store.requestAcEvidence(goal, {
    acId: 'AC-ORD-999', note: '补证', requestId: 'req-3', expectedRevision: contract.revision, expectedTarget: 'abc1234',
  }), {
    status: 404, message: '未知 AC：AC-ORD-999（不在这个目标的契约范围内）',
    code: 'goals.ac-unknown-contract', values: { acId: 'AC-ORD-999' },
  })
  await assertGoalError(store.importWorkflowValidations(goal, {}), {
    status: 400, message: '没有可导入的验证记录', code: 'goals.validation-import-empty', noValues: true,
  })
  const gapsError = await assertGoalError(store.importWorkflowValidations(goal, { records: [{}] }), {
    status: 400, message: error => `验证记录必须携带被测版本与定义摘要（服务端不会补齐）：${error.i18n.values.detail}`,
    code: 'goals.validation-import-gaps',
  })
  assert.equal(gapsError.i18n.values.detail, '第 1 条缺 acDigest、contractRevision、specDigest、target')
  const exceptionError = await assertGoalError(store.decideException(goal, {}), {
    status: 409, message: error => `不能接受这个例外：${error.i18n.values.detail}`, code: 'goals.exception-rejected',
  })
  assert.ok(exceptionError.i18n.values.detail.length > 0)
  await assertGoalError(store.acceptWorkflow(goal, {}), {
    status: 400, message: '签收须带请求标识和实际核对说明', code: 'goals.accept-input-required', noValues: true,
  })
})

test('ledger initialization failure preserves the 500 wrapper with goals.ledger-init-failed twin', async (t) => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  await writeFile(join(store.stateDir, 'workflow'), 'not a directory')
  const error = await assertGoalError(store.open(await draft(store), wfConfig), {
    status: 500, message: caught => `目标的验证台账建立失败：${caught.i18n.values.detail}`,
    code: 'goals.ledger-init-failed',
  })
  assert.ok(error.i18n.values.detail.length > 0)
  assert.equal(store.list().length, 0)
})
