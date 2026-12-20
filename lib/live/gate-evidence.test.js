import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowStore } from './workflow-store.js'
import { buildContract, evaluateAcs } from './verification.js'
import { GoalStore } from './goals.js'
import { parseGateAcResults, recordGateAcEvidence, writeEvidenceArtifactWithIntegrity } from './gate-evidence.js'

const report = results => 'build ok\n```json\n' + JSON.stringify({ acResults: results }) + '\n```\n'

const CANDIDATE = { id: 'cand_1', commit: 'c'.repeat(40), tree: 't'.repeat(40),
  digest: 'd'.repeat(64), baseSha: 'b'.repeat(40) }

async function fixture({ evidence = '单测', acs = ['AC-1'], contractTarget = CANDIDATE.commit } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gate-evidence-'))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'G-1' })
  await store.load()
  await store.claim('test')
  const contract = buildContract({ revision: 2, specDigest: 'spec-digest', acs: acs.map(id => ({ id, title: id,
    scenario: 's', action: 'a', expected: 'e', evidence })) })
  await store.atomic(state => {
    state.nodes = [{ id: 'implement', taskRole: 'implement', status: 'running', ticketId: 'tkt_1' }]
    state.contract = { ...contract, target: contractTarget, environment: 'uat', confirmedAt: '2026-12-09T00:00:00Z' }
    return state
  })
  const tickets = { tkt_1: { id: 'tkt_1', goalId: 'G-1', workflow: { goalId: 'G-1', nodeId: 'implement' } } }
  const engine = { stateDir: dir, state: { tickets }, goals: { workflowFor: async () => store } }
  return { dir, store, engine, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const run = () => ({ id: 'run_1', ticketId: 'tkt_1', candidate: CANDIDATE })
const ticket = () => ({ id: 'tkt_1', goalId: 'G-1', workflow: { goalId: 'G-1', nodeId: 'implement' } })
const repo = (acIds = ['AC-1']) => ({ gates: [{ name: 'backend', command: 'mvn test', acIds }] })
const gate = (output, over = {}) => ({ name: 'backend', command: 'mvn test', state: 'passed', exitCode: 0,
  at: '2026-12-09T01:00:00.000Z', output, ...over })

test('gate AC evidence: 解析最后一个 acResults JSON 块，缺失/坏 JSON 明确报错', () => {
  assert.deepEqual(parseGateAcResults(report([{ acId: 'AC-1', result: 'passed' }])).results,
    [{ acId: 'AC-1', result: 'passed' }])
  assert.match(parseGateAcResults('no json').error, /没有/)
  const last = '```json\n{"acResults":[{"acId":"OLD","result":"failed"}]}\n```\n'
    + '```json\n{"acResults":[{"acId":"AC-1","result":"passed"}]}\n```'
  assert.equal(parseGateAcResults(last).results[0].acId, 'AC-1')
})

test('gate AC evidence: 通过闸门写程序验证记录与持久工件，重放同一轮不重复', async () => {
  const f = await fixture()
  try {
    const gates = [gate(report([{ acId: 'AC-1', result: 'passed', observed: '42 tests passed' }]))]
    const first = await recordGateAcEvidence({ engine: f.engine, repo: repo(), run: run(), ticket: ticket(), gates })
    assert.equal(first.ok, true, first.reason)
    assert.equal(first.recorded, 1)
    const { records } = await f.store.listRecords('verification')
    assert.equal(records.length, 1)
    const record = records[0]
    assert.equal(record.acId, 'AC-1')
    assert.equal(record.target, 'c'.repeat(40))
    assert.equal(record.environment, 'uat')
    assert.equal(record.contractRevision, 2)
    assert.equal(record.specDigest, 'spec-digest')
    assert.deepEqual(record.verifier, { kind: 'program', id: 'gate:backend' })
    assert.equal(record.result, 'passed')
    assert.match(record.evidenceRefs[0], /^gate-run_1-backend-/)
    const artifact = await readFile(join(f.dir, 'artifacts', record.evidenceRefs[0]), 'utf8')
    assert.match(artifact, /42 tests passed/)
    assert.equal(record.evidenceBytes, Buffer.byteLength(artifact))
    assert.equal(record.evidenceSha256, createHash('sha256').update(artifact).digest('hex'))
    // 产生的记录能被验证求值直接使用：闸门证据闭合到 AC 通过，而不是只写了一条台账。
    const evaluation = evaluateAcs({ contract: { ...f.store.ensureLoaded().contract, target: 'c'.repeat(40),
      environment: 'uat' }, records: [record], target: 'c'.repeat(40), evidenceAvailable: () => true })
    assert.equal(evaluation.outcome, 'passed')
    assert.equal(evaluation.results[0].state, 'passed')
    assert.equal(evaluation.results[0].reviewRunId, 'run_1')
    // 同一轮同样的闸门结果重放：稳定 id + 同内容，不写第二条事实。
    const again = await recordGateAcEvidence({ engine: f.engine, repo: repo(), run: run(), ticket: ticket(), gates })
    assert.equal(again.ok, true)
    assert.equal((await f.store.listRecords('verification')).records.length, 1)
  } finally { await f.cleanup() }
})

test('conflicting report replay preserves the original artifact; tampering invalidates pinned program evidence', async () => {
  const f = await fixture()
  try {
    const input = { engine: f.engine, repo: repo(), run: run(), ticket: ticket(),
      gates: [gate(report([{ acId: 'AC-1', result: 'passed', observed: '原始通过' }]))] }
    assert.equal((await recordGateAcEvidence(input)).ok, true)
    const [record] = (await f.store.listRecords('verification')).records
    const artifactPath = join(f.dir, 'artifacts', record.evidenceRefs[0])
    const original = await readFile(artifactPath)
    const conflict = await recordGateAcEvidence({ ...input,
      gates: [gate(report([{ acId: 'AC-1', result: 'failed', observed: '冲突重放' }]))] })
    assert.equal(conflict.ok, false)
    assert.deepEqual(await readFile(artifactPath), original, 'conflicting replay must not replace accepted evidence')
    const goals = new GoalStore({ stateDir: f.dir })
    assert.equal(goals.evidenceAvailable(record.evidenceRefs[0], record), true)
    const changed = Buffer.from(original)
    changed[0] ^= 1
    await writeFile(artifactPath, changed)
    assert.equal(changed.length, original.length)
    assert.equal(goals.evidenceAvailable(record.evidenceRefs[0], record), false, 'same-length replacement fails its digest')
    const evaluation = evaluateAcs({ contract: f.store.ensureLoaded().contract, records: [record], target: record.target,
      evidenceAvailable: (ref, row) => goals.evidenceAvailable(ref, row) })
    assert.equal(evaluation.results[0].validity, 'missing-evidence')
  } finally { await f.cleanup() }
})

test('integrity metadata measures UTF-8 bytes and artifact names remain within filesystem limits', async () => {
  const f = await fixture()
  try {
    const artifact = await writeEvidenceArtifactWithIntegrity({ stateDir: f.dir, prefix: 'p'.repeat(90),
      runId: 'r'.repeat(90), name: 'n'.repeat(90), at: 'now', output: '中文证据' })
    assert.ok(Buffer.byteLength(artifact.ref) <= 255)
    const body = await readFile(join(f.dir, 'artifacts', artifact.ref))
    assert.equal(artifact.evidenceBytes, body.length)
    assert.equal(artifact.evidenceSha256, createHash('sha256').update(body).digest('hex'))
  } finally { await f.cleanup() }
})

test('oversized passing output must not produce AC evidence whose saved artifact omits the assertions', async () => {
  const f = await fixture()
  try {
    const output = '诊断'.repeat(120000) + report([{ acId: 'AC-1', result: 'passed', observed: '尾部断言通过' }])
    const result = await recordGateAcEvidence({ engine: f.engine, repo: repo(), run: run(), ticket: ticket(), gates: [gate(output)] })
    assert.equal(result.ok, false, 'a digest of a truncated prefix does not prove the omitted assertion')
    assert.match(result.reason, /截断|超出.*上限/)
    assert.equal((await f.store.listRecords('verification')).records.length, 0)
  } finally { await f.cleanup() }
})

test('a truncated diagnostic reports its original size and ends on a valid UTF-8 boundary', async () => {
  const f = await fixture()
  try {
    const output = '中'.repeat(90000)
    const artifact = await writeEvidenceArtifactWithIntegrity({ stateDir: f.dir, runId: 'utf8', name: 'large', at: 'now', output })
    const saved = await readFile(join(f.dir, 'artifacts', artifact.ref))
    assert.equal(artifact.truncated, true)
    assert.equal(artifact.originalBytes, Buffer.byteLength(output + '\n'))
    assert.ok(saved.length <= 200000)
    assert.equal(saved.length, artifact.evidenceBytes)
    assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(saved).includes('\uFFFD'), false)
  } finally { await f.cleanup() }
})

test('gate AC evidence: 声明了 acIds 的通过闸门必须给出每条 AC 的结果', async () => {
  const f = await fixture()
  try {
    const missing = await recordGateAcEvidence({ engine: f.engine, repo: repo(), run: run(), ticket: ticket(),
      gates: [gate(report([{ acId: 'AC-2', result: 'passed' }]))] })
    assert.equal(missing.ok, false)
    assert.match(missing.reason, /未声明的 AC|不在本目标契约范围|没有报告 AC-1/)
    const noBlock = await recordGateAcEvidence({ engine: f.engine, repo: repo(), run: run(), ticket: ticket(),
      gates: [gate('all green')] })
    assert.equal(noBlock.ok, false)
    assert.match(noBlock.reason, /acResults/)
    assert.equal((await f.store.listRecords('verification')).records.length, 0)
  } finally { await f.cleanup() }
})

test('gate AC evidence: 人工 AC / 契约外 AC / dry-run 不写程序记录', async () => {
  const manual = await fixture({ evidence: '人工' })
  try {
    const result = await recordGateAcEvidence({ engine: manual.engine, repo: repo(), run: run(), ticket: ticket(),
      gates: [gate(report([{ acId: 'AC-1', result: 'passed' }]))] })
    assert.equal(result.ok, false)
    assert.match(result.reason, /人工 AC/)
  } finally { await manual.cleanup() }
  const scoped = await fixture()
  try {
    const result = await recordGateAcEvidence({ engine: scoped.engine, repo: repo(['AC-9']), run: run(), ticket: ticket(),
      gates: [gate(report([{ acId: 'AC-9', result: 'passed' }]))] })
    assert.equal(result.ok, false)
    assert.match(result.reason, /不在本目标契约范围内/)
    const dry = await recordGateAcEvidence({ engine: scoped.engine, repo: repo(), run: run(), ticket: ticket(),
      gates: [gate(report([{ acId: 'AC-1', result: 'passed' }]), { dryRun: true })] })
    assert.equal(dry.ok, true)
    assert.equal(dry.recorded, 0)
  } finally { await scoped.cleanup() }
})
