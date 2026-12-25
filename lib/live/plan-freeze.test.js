import test from 'node:test'
import assert from 'node:assert/strict'
import { freezePlan, validatePlanResults, validateIndependentReview } from './plan-freeze.js'
import { nodeOutcomeOf, workflowBrief } from './workflow-run.js'

const context = { target: 'candidate-a', revision: 3,
  acs: [{ id: 'AC-1' }, { id: 'AC-2' }], allowedActions: ['read-only-verification'] }
const proposal = () => ({ target: 'candidate-a', checks: [
  { acId: 'AC-1', condition: 'business object is correct', method: 'read candidate file', capabilities: ['workspace-file-read'], evidence: ['raw file'], sources: ['spec'] },
  { acId: 'AC-1', condition: 'same object survives refresh', method: 'read candidate file again', capabilities: ['workspace-file-read'], evidence: ['file content'], sources: ['code'] },
  { acId: 'AC-2', condition: 'status is settled', method: 'read status file', capabilities: ['workspace-file-read'], evidence: ['object state'], sources: ['runtime'] },
], actions: [] })

test('Agent can propose multiple heterogeneous checks without a prefilled list; Host freezes full AC coverage', () => {
  const frozen = freezePlan(proposal(), context)
  assert.equal(frozen.checks.length, 3)
  assert.deepEqual(frozen.checks.map(check => check.id), ['check-1', 'check-2', 'check-3'])
  assert.match(frozen.digest, /^[a-f0-9]{64}$/)
  assert.equal(freezePlan(proposal(), context).digest, frozen.digest)
  for (const changed of [{ target: 'other' }, { checks: proposal().checks.slice(0, 2) },
    { checks: [{ ...proposal().checks[0], acId: 'AC-X' }, ...proposal().checks.slice(1)] },
    { actions: [{ id: 'a', purpose: 'sample', resource: 'object', effect: 'write', recovery: 'restore' }] }])
    assert.throws(() => freezePlan({ ...proposal(), ...changed }, context))
  assert.notEqual(freezePlan(proposal(), { ...context, revision: 4 }).digest, frozen.digest)
  assert.throws(() => freezePlan({ ...proposal(), checks: [{ ...proposal().checks[0], capabilities: ['network'] }, ...proposal().checks.slice(1)] },
    { ...context, allowedCapabilities: ['workspace-file-read'] }), /未授权能力/)
})

test('read-only report must cover each frozen condition and bind its evidence to the AC', () => {
  const plan = freezePlan(proposal(), context)
  const report = { planDigest: plan.digest, acs: [
    { acId: 'AC-1', result: 'passed', observed: 'business object checked twice',
      evidenceRefs: ['raw-page', 'response-body'], checks: [
        { checkId: 'check-1', result: 'passed', observed: 'object matches', evidenceRefs: ['raw-page'] },
        { checkId: 'check-2', result: 'passed', observed: 'same object after refresh', evidenceRefs: ['response-body'] },
      ] },
    { acId: 'AC-2', result: 'passed', observed: 'status checked', evidenceRefs: ['object-state'], checks: [
      { checkId: 'check-3', result: 'passed', observed: 'settled', evidenceRefs: ['object-state'] },
    ] },
  ] }
  const binding = { target: context.target, revision: context.revision, acIds: context.acs.map(ac => ac.id) }
  assert.equal(validatePlanResults(plan, report, binding).length, 2)
  assert.match(workflowBrief({ goal: { id: 'g1' }, node: { id: 'verify-readonly', taskRole: 'verify-readonly', deliverable: 'report' },
    contract: { target: context.target, revision: context.revision, acs: context.acs, frozenPlan: plan } }), /check-3/)
  const wrong = structuredClone(report)
  wrong.acs[0].checks[0].observed = 'HTTP 200'
  wrong.acs[0].checks[0].evidenceRefs = ['unbound']
  assert.throws(() => validatePlanResults(plan, wrong, binding), /缺少观察或证据/)
  const omitted = structuredClone(report)
  omitted.acs[0].checks.pop()
  assert.throws(() => validatePlanResults(plan, omitted, binding), /缺少冻结条件/)
  const falsePass = structuredClone(report)
  falsePass.acs[1].checks[0].result = 'failed'
  assert.throws(() => validatePlanResults(plan, falsePass, binding), /结果冲突/)
  assert.throws(() => validatePlanResults(plan, report, { ...binding, target: 'other' }), /不匹配/)
  assert.throws(() => validatePlanResults({ ...plan, checks: plan.checks.slice(0, 2) }, report, binding), /不匹配/)
})

test('workflow report only advances after Host validates the frozen plan', () => {
  const node = { id: 'plan-freeze', taskRole: 'plan-freeze', kind: 'bot', deliverable: 'report' }
  assert.match(workflowBrief({ goal: { id: 'g1' }, node,
    contract: { target: context.target, revision: context.revision, acs: context.acs } }),
  /target 必须逐字等于 "candidate-a"；不要附加候选 ID、tree/)
  assert.match(workflowBrief({ goal: { id: 'g1' }, node,
    contract: { target: context.target, revision: context.revision, acs: context.acs } }), /仅能用 read 读取候选工作树/)
  const ticket = { id: 't1', status: 'closed', links: { report: { text: '```json\n' + JSON.stringify(proposal()) + '\n```' } } }
  const contract = { target: context.target, revision: context.revision, acs: context.acs }
  assert.equal(nodeOutcomeOf({ node, ticket, contract }).state, 'succeeded')
  ticket.links.report.text = '```json\n' + JSON.stringify({ ...proposal(), checks: proposal().checks.slice(0, 2) }) + '\n```'
  assert.equal(nodeOutcomeOf({ node, ticket, contract }).state, 'failed')
})

test('independent review binds the first report and cannot pass with a failed condition', () => {
  const plan = freezePlan(proposal(), context)
  const review = { target: context.target, planDigest: plan.digest, verificationDigest: 'b'.repeat(64),
    verdict: 'pass', acs: context.acs.map(ac => ({ acId: ac.id, result: 'passed', observed: 're-read candidate',
      evidenceRefs: ['candidate.txt:1'], checks: plan.checks.filter(check => check.acId === ac.id)
        .map(check => ({ checkId: check.id, result: 'passed', observed: 'line checked', evidenceRefs: ['candidate.txt:1'] })) })) }
  const binding = { target: context.target, revision: context.revision,
    acIds: context.acs.map(ac => ac.id), verificationDigest: review.verificationDigest }
  assert.equal(validateIndependentReview(plan, review, binding).length, 2)
  assert.throws(() => validateIndependentReview(plan, { ...review, verificationDigest: 'c'.repeat(64) }, binding), /原报告/)
  const falsePass = structuredClone(review)
  falsePass.acs[0].checks[0].result = 'failed'
  assert.throws(() => validateIndependentReview(plan, falsePass, binding), /结果冲突/)
  falsePass.verdict = 'fail'
  falsePass.acs[0].result = 'failed'
  assert.equal(validateIndependentReview(plan, falsePass, binding)[0].result, 'failed')
})
