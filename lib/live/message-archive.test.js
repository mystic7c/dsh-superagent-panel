import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoordinationStore } from './coordination.js'
import { normalizeClaims, evaluateBinding, evaluateConsensus } from './evidence-claims.js'
import * as evidenceClaims from './evidence-claims.js'
const inspectBinding = (...args) => evidenceClaims.inspectBinding(...args)
import { GoalStore } from './goals.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

const sha256 = content => createHash('sha256').update(content).digest('hex')

async function coordFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'archive-'))
  const store = new CoordinationStore({ stateDir: dir })
  await store.load()
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, store }
}

async function readyCollab(store, goalId = 'G-ARCHIVE') {
  const { id } = await store.createCollaboration({ goalId, title: '长调查' })
  const plan = await store.proposePlan(id, { tasks: [{ key: 'i', title: '调查', roleId: 'R-000001' }] })
  await store.adoptPlan(id, plan.id)
  const taskId = plan.tasks[0].id
  await store.updateTask(id, taskId, { status: 'succeeded' })
  return { id, plan, taskId }
}

test('AC-MESSAGE-ARCHIVE-01 长消息完整原文持久保留，列表只给有界截断投影与原文引用', async t => {
  const { dir, store } = await coordFixture(t)
  const { id: collabId, plan, taskId } = await readyCollab(store)
  const longBody = '长调查原文，包含结论与证据索引。'.repeat(320) + '末尾标记'
  assert.ok(longBody.length > 4000)
  const message = await store.addMessage(collabId, { kind: 'observation', taskId, body: longBody })
  const raw = JSON.parse(await readFile(join(dir, 'coordination.json'), 'utf8'))
  const stored = raw.messages.find(item => item.id === message.id)
  assert.equal(stored.body, longBody, '完整原文必须原样持久化，不先截断')
  assert.equal(stored.bodyMeta.version, 1)
  assert.equal(stored.bodyMeta.complete, true)
  assert.equal(stored.bodyMeta.chars, longBody.length)
  assert.equal(stored.bodyMeta.bytes, Buffer.byteLength(longBody, 'utf8'))
  assert.equal(stored.bodyMeta.sha256, sha256(longBody))
  assert.equal(stored.bodyRef, `message:${collabId}:${message.id}`)

  const view = store.collaborationView(collabId)
  const projected = view.messages.find(item => item.id === message.id)
  assert.equal(projected.body, undefined, '列表投影不得携带完整原文')
  assert.equal(projected.bodyRef, stored.bodyRef)
  assert.equal(projected.bodyStatus, 'complete')
  assert.equal(projected.originalAvailable, true)
  assert.equal(projected.truncated, true)
  assert.equal(typeof projected.bodyPreview, 'string')
  assert.ok(projected.bodyPreview.length < longBody.length)
  assert.ok(longBody.startsWith(projected.bodyPreview))
  assert.equal(projected.bytes, stored.bodyMeta.bytes)
  assert.equal(projected.sha256, stored.bodyMeta.sha256)

  // 短消息不标截断，但同样不把原文塞进列表。
  const short = await store.addMessage(collabId, { kind: 'note', body: '简短交流' })
  const shortView = store.collaborationView(collabId).messages.find(item => item.id === short.id)
  assert.equal(shortView.body, undefined)
  assert.equal(shortView.truncated, false)
  assert.equal(shortView.bodyPreview, '简短交流')
  assert.equal(shortView.bodyStatus, 'complete')

  // 未决项与任务/计划投影不受消息截断影响。
  const conflict = await store.addMessage(collabId, { kind: 'conflict', taskId, body: longBody })
  const after = store.collaborationView(collabId)
  assert.equal(after.plans[0].tasks[0].status, 'succeeded')
  assert.equal(after.plans[0].tasks[0].id, taskId)
  assert.equal(after.currentPlanId, plan.id)
  assert.equal(after.messageGaps.length, 0)
  assert.equal(after.messages.find(item => item.id === conflict.id).status, 'open')
  assert.ok(after.messages.find(item => item.id === conflict.id).bodyPreview.length > 0)
})

test('AC-MESSAGE-ARCHIVE-01 原文按需分页：稳定顺序、条数与字节有界、UTF-8 安全、游标校验、重启可读', async t => {
  const { dir, store } = await coordFixture(t)
  const { id: collabId } = await readyCollab(store)
  const body = '开头' + '调查记录📌'.repeat(900) + '结尾'
  const message = await store.addMessage(collabId, { kind: 'observation', body })
  const pages = []
  let cursor = ''
  do {
    const page = await store.messagePage(collabId, { messageId: message.id, limit: 4000, ...(cursor ? { cursor } : {}) })
    assert.equal(page.bodyStatus, 'complete')
    assert.equal(page.sha256, sha256(body))
    assert.equal(page.totalChars, body.length)
    assert.equal(page.totalBytes, Buffer.byteLength(body, 'utf8'))
    assert.ok(page.text.length > 0)
    assert.ok(page.text.length <= 4000)
    assert.ok(Buffer.byteLength(page.text, 'utf8') <= 16 * 1024, '单页字节必须 ≤ 16KiB')
    assert.equal(page.bytes, Buffer.byteLength(page.text, 'utf8'))
    assert.equal(page.offset, pages.reduce((sum, item) => sum + item.text.length, 0))
    if (page.hasMore) {
      assert.equal(page.done, false)
      assert.ok(page.nextCursor)
    } else {
      assert.equal(page.done, true)
      assert.equal(page.nextCursor, null)
    }
    pages.push(page)
    cursor = page.nextCursor ?? ''
    assert.ok(pages.length < 50)
  } while (cursor)
  assert.ok(pages.length >= 2, '超过字节上限的原文必须分多页')
  const joined = pages.map(item => item.text).join('')
  assert.equal(joined, body)
  assert.equal(joined.includes('\uFFFD'), false, '不得切开 UTF-8 码点')
  assert.equal(pages.map(item => item.offset).every((value, index) => index === 0 || value > pages[index - 1].offset), true)

  // 小页按字符有界且顺序拼接一致。
  const tail = []
  let small = ''
  do {
    const page = await store.messagePage(collabId, { messageId: message.id, limit: 7, ...(small ? { cursor: small } : {}) })
    assert.ok(page.text.length <= 7)
    tail.push(page.text)
    small = page.nextCursor ?? ''
  } while (small)
  assert.equal(tail.join(''), body)

  // 重启后同一引用可读。
  const restarted = new CoordinationStore({ stateDir: dir })
  await restarted.load()
  const reread = await restarted.messagePage(collabId, { messageId: message.id, limit: 7 })
  assert.equal(reread.text, tail[0])

  // 无效游标、错配消息、未知消息、篡改原文都有稳定错误。
  await assert.rejects(() => store.messagePage(collabId, { messageId: message.id, cursor: 'not-a-cursor' }),
    error => error.httpStatus === 400 && error.i18n?.code === 'coordination.message-cursor-invalid')
  const other = await store.addMessage(collabId, { kind: 'note', body: '另一条消息的原文' })
  await assert.rejects(() => store.messagePage(collabId, { messageId: other.id, cursor: reread.nextCursor }),
    error => error.httpStatus === 400 && error.i18n?.code === 'coordination.message-cursor-invalid')
  await assert.rejects(() => store.messagePage(collabId, { messageId: 'M-999999' }),
    error => error.httpStatus === 404 && error.i18n?.code === 'coordination.message-unknown')
  const tampered = JSON.parse(await readFile(join(dir, 'coordination.json'), 'utf8'))
  tampered.messages.find(item => item.id === message.id).body = body.replace('开头', '篡改')
  await writeFile(join(dir, 'coordination.json'), JSON.stringify(tampered))
  const tamperedStore = new CoordinationStore({ stateDir: dir })
  await tamperedStore.load()
  await assert.rejects(() => tamperedStore.messagePage(collabId, { messageId: message.id }),
    error => error.httpStatus === 409 && error.i18n?.code === 'coordination.message-body-mismatch')
})

test('AC-MESSAGE-ARCHIVE-01 limit=1 从代理对起始处也返回整码点并推进游标，拒绝代理对中间的游标', async t => {
  const { dir, store } = await coordFixture(t)
  const { id: collabId } = await readyCollab(store)
  const body = '😀😁😂abc'
  const message = await store.addMessage(collabId, { kind: 'observation', body })
  const pages = []
  let cursor = ''
  do {
    const page = await store.messagePage(collabId, { messageId: message.id, limit: 1, ...(cursor ? { cursor } : {}) })
    assert.ok(page.text.length > 0, '代理对起始处不得返回空页')
    assert.ok(page.text.length <= 2, 'limit=1 仍需完整返回一个代理对码点')
    assert.equal(page.offset, pages.reduce((sum, item) => sum + item.text.length, 0))
    if (page.hasMore) assert.ok(page.nextCursor && page.nextCursor !== cursor, '游标必须推进')
    pages.push(page)
    cursor = page.nextCursor ?? ''
    assert.ok(pages.length < 30)
  } while (cursor)
  assert.equal(pages.map(item => item.text).join(''), body)
  assert.equal(pages.every(item => !/[\uD800-\uDFFF]/.test(item.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))), true)
  const inside = Buffer.from(JSON.stringify({ v: 1, kind: 'message-body', collaborationId: collabId,
    messageId: message.id, offset: 1, sha256: sha256(body) })).toString('base64url')
  await assert.rejects(() => store.messagePage(collabId, { messageId: message.id, limit: 1, cursor: inside }),
    error => error.httpStatus === 400 && error.i18n?.code === 'coordination.message-cursor-invalid')
  assert.equal(dir.length > 0, true)
})

test('AC-MESSAGE-ARCHIVE-01 历史无完整标记消息不可伪造回读；补读分页有界并保留缺失区间', async t => {
  const { dir, store } = await coordFixture(t)
  const { id: collabId } = await readyCollab(store)
  const created = []
  for (let i = 0; i < 55; i += 1) created.push(await store.addMessage(collabId, { kind: 'note', body: `补读消息 ${i + 1}` }))
  const first = await store.backfillMessages(collabId, { fromSeq: 1, toSeq: 55 })
  assert.equal(first.messages.length <= 50, true, '单次补读条数必须 ≤ 50')
  assert.equal(first.hasMore, true)
  assert.ok(first.nextCursor)
  const firstBytes = first.messages.reduce((sum, item) => sum + Buffer.byteLength(String(item.bodyPreview ?? ''), 'utf8'), 0)
  assert.ok(firstBytes <= 64 * 1024)
  const second = await store.backfillMessages(collabId, { fromSeq: 1, toSeq: 55, cursor: first.nextCursor })
  assert.equal(second.messages.length, 55 - first.messages.length)
  assert.equal(second.done, true)
  assert.equal(second.hasMore, false)
  assert.equal(second.nextCursor, null)
  const seqs = [...first.messages, ...second.messages].map(item => item.seq)
  assert.deepEqual(seqs, created.map(item => item.seq))
  assert.deepEqual(second.missingRanges, [])
  await assert.rejects(() => store.backfillMessages(collabId, { fromSeq: 1, toSeq: 55, cursor: 'bad' }),
    error => error.httpStatus === 400 && /backfill/.test(error.i18n?.code ?? ''))
  // 缺页仍可识别。
  const raw = JSON.parse(await readFile(join(dir, 'coordination.json'), 'utf8'))
  raw.messages = raw.messages.filter(item => item.seq !== created[3].seq)
  await writeFile(join(dir, 'coordination.json'), JSON.stringify(raw))
  const gapped = new CoordinationStore({ stateDir: dir })
  await gapped.load()
  const view = gapped.collaborationView(collabId)
  assert.deepEqual(view.messageGaps, [[created[3].seq, created[3].seq]])

  // 历史旧消息（无 bodyMeta）不得伪造原文可回读。
  raw.messages.push({ id: 'M-LEGACY', seq: 900, collaborationId: collabId, kind: 'note',
    body: '历史已截断消息'.repeat(500), snapshot: { seq: 900, planRevision: null, taskSnapshot: null }, receipts: [], status: 'recorded',
    at: new Date().toISOString() })
  await writeFile(join(dir, 'coordination.json'), JSON.stringify(raw))
  const legacyStore = new CoordinationStore({ stateDir: dir })
  await legacyStore.load()
  const legacy = legacyStore.collaborationView(collabId).messages.find(item => item.id === 'M-LEGACY')
  assert.equal(legacy.bodyStatus, 'legacy-unverified')
  assert.equal(legacy.originalAvailable, false)
  assert.equal(legacy.truncated, true)
  assert.equal(legacy.body, undefined)
  await assert.rejects(() => legacyStore.messagePage(collabId, { messageId: 'M-LEGACY' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'coordination.message-body-unavailable')
})

test('AC-MESSAGE-ARCHIVE-02 原件缺件/不可读/大小不符/摘要不符/未绑定返回稳定原因并硬阻断', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'archive-evidence-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  const content = 'experiment result: 42\n'
  await writeFile(join(dir, 'artifacts/good.log'), content)
  await mkdir(join(dir, 'artifacts/unreadable-dir'))
  await writeFile(join(dir, 'artifacts/empty.log'), '')
  const bytes = Buffer.byteLength(content)
  const digest = sha256(content)
  const binding = over => ({ ref: 'artifact:good.log', sha256: digest, bytes, recordedAt: '2026-12-20T00:00:00.000Z',
    goalId: 'G-EVIDENCE', verifierRole: 'verifier-b', target: 'abc1234', submittedBy: { kind: 'member', id: 'inst-a' }, ...over })
  const inspect = over => inspectBinding(dir, binding(over))
  const valid = inspect({})
  assert.equal(valid.ok, true)
  assert.equal(valid.state, 'valid')
  assert.equal(evaluateBinding(dir, binding({})), 'valid')
  assert.deepEqual(valid.expected, { bytes, sha256: digest })
  assert.deepEqual(valid.actual, { bytes, sha256: digest })

  const missing = inspect({ ref: 'artifact:nope.log' })
  assert.deepEqual({ ok: missing.ok, state: missing.state, reasonCode: missing.reasonCode }, { ok: false, state: 'missing', reasonCode: 'evidence.missing' })
  const unreadable = inspect({ ref: 'artifact:unreadable-dir' })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.reasonCode, 'evidence.unreadable')
  const empty = inspect({ ref: 'artifact:empty.log' })
  assert.equal(empty.ok, false)
  assert.equal(empty.reasonCode, 'evidence.unreadable')
  const sizeMismatch = inspect({ bytes: bytes + 5 })
  assert.deepEqual({ ok: sizeMismatch.ok, state: sizeMismatch.state, reasonCode: sizeMismatch.reasonCode,
    actualBytes: sizeMismatch.actual.bytes, expectedBytes: sizeMismatch.expected.bytes },
  { ok: false, state: 'stale', reasonCode: 'evidence.size-mismatch', actualBytes: bytes, expectedBytes: bytes + 5 })
  const digestMismatch = inspect({ sha256: 'a'.repeat(64) })
  assert.deepEqual({ ok: digestMismatch.ok, state: digestMismatch.state, reasonCode: digestMismatch.reasonCode },
    { ok: false, state: 'stale', reasonCode: 'evidence.digest-mismatch' })
  const unbound = inspect({ sha256: '' })
  assert.equal(unbound.ok, false)
  assert.equal(unbound.state, 'unbound')
  assert.equal(unbound.reasonCode, 'evidence.unbound')
  const traversal = inspect({ ref: 'artifact:../outside.log' })
  assert.equal(traversal.ok, false)
  assert.equal(traversal.reasonCode, 'evidence.unbound')
  assert.equal(evaluateBinding(dir, binding({ ref: 'artifact:nope.log' })), 'missing')
  assert.equal(evaluateBinding(dir, binding({ sha256: 'a'.repeat(64) })), 'stale')

  // 共识结论：所有异常原因都进入 blockers 并硬阻断为 ready=false。
  const claim = (ref, over = {}) => ({ id: 'V1', kind: 'verified', text: '缓存降延迟', target: 'G-EVIDENCE', verifierRole: 'verifier-b',
    evidence: [{ ref, ...over }] })
  const pack = normalizeClaims([claim('artifact:good.log', { sha256: digest, bytes, recordedAt: '2026-12-20T00:00:00.000Z', goalId: 'G-EVIDENCE' })],
    { now: '2026-12-20T00:00:00.000Z', actor: { kind: 'member', id: 'inst-a' }, goalId: 'G-EVIDENCE', planId: 'P1', planRevision: 1, stateDir: dir, target: 'abc1234' })
  assert.equal(pack.ok, true)
  const ledger = { outcome: 'passed', goalId: 'G-EVIDENCE', planId: 'P1', planRevision: 1, target: 'abc1234',
    acs: [{ acId: 'AC-TEST-1', state: 'passed', validity: 'current', evidenceRefs: ['artifact:good.log'] }] }
  assert.equal(evaluateConsensus({ conclusion: {}, claims: pack.claims, ledger, stateDir: dir }).ready, true)
  await writeFile(join(dir, 'artifacts/good.log'), content.replace('42', '43'))
  const stale = evaluateConsensus({ conclusion: {}, claims: pack.claims, ledger, stateDir: dir })
  assert.equal(stale.ready, false)
  const blocker = stale.blockers.find(item => item.code === 'evidence.stale')
  assert.equal(blocker.claimId, 'V1')
  assert.equal(blocker.ref, 'artifact:good.log')
  assert.equal(blocker.state, 'stale')
  assert.equal(blocker.reasonCode, 'evidence.digest-mismatch')
  assert.notEqual(stale.status, 'ready')
})

test('AC-MESSAGE-ARCHIVE-02 消息原文引用：完整原文通过，截断/历史/缺件/摘要不符一律拒绝且不降级', async t => {
  const { dir, store } = await coordFixture(t)
  const collab = await store.createCollaboration({ goalId: 'G-MESSAGE', title: '原文引用' })
  const plan = await store.proposePlan(collab.id, { tasks: [{ key: 'i', title: '调查', roleId: 'R-000001' }] })
  await store.adoptPlan(collab.id, plan.id)
  const body = '消息证据原文。'.repeat(700)
  const message = await store.addMessage(collab.id, { kind: 'observation', body })
  const ref = `message:${collab.id}:${message.id}`
  const base = { ref, sha256: sha256(body), bytes: Buffer.byteLength(body), recordedAt: '2026-12-20T00:00:00.000Z',
    goalId: 'G-MESSAGE', verifierRole: 'verifier-b', target: 'G-MESSAGE', submittedBy: { kind: 'member', id: 'inst-a' } }
  const ok = inspectBinding(dir, base)
  assert.equal(ok.ok, true)
  assert.equal(ok.state, 'valid')
  const wrongDigest = inspectBinding(dir, { ...base, sha256: 'b'.repeat(64) })
  assert.equal(wrongDigest.ok, false)
  assert.equal(wrongDigest.state, 'stale')
  assert.equal(wrongDigest.reasonCode, 'evidence.digest-mismatch')
  const wrongBytes = inspectBinding(dir, { ...base, bytes: base.bytes + 1 })
  assert.equal(wrongBytes.reasonCode, 'evidence.size-mismatch')
  const missing = inspectBinding(dir, { ...base, ref: `message:${collab.id}:M-999999` })
  assert.equal(missing.reasonCode, 'evidence.missing')

  // 历史无 bodyMeta 的消息：无法确认完整原文 → evidence.truncated 拒绝。
  const raw = JSON.parse(await readFile(join(dir, 'coordination.json'), 'utf8'))
  raw.messages.push({ id: 'M-LEGACY', seq: 900, collaborationId: collab.id, kind: 'note',
    body, snapshot: { seq: 900, planRevision: null, taskSnapshot: null }, receipts: [], status: 'recorded', at: new Date().toISOString() })
  await writeFile(join(dir, 'coordination.json'), JSON.stringify(raw))
  const legacyStore = new CoordinationStore({ stateDir: dir })
  await legacyStore.load()
  const legacy = await legacyStore.addMessage(collab.id, { kind: 'note', body: '另一条' })
  const legacyInspect = inspectBinding(dir, { ...base, ref: `message:${collab.id}:M-LEGACY` })
  assert.equal(legacyInspect.ok, false)
  assert.equal(legacyInspect.state, 'stale')
  assert.equal(legacyInspect.reasonCode, 'evidence.truncated')

  // 损坏：原文与 bodyMeta 不一致 → 摘要不符拒绝。
  const broken = JSON.parse(await readFile(join(dir, 'coordination.json'), 'utf8'))
  broken.messages.find(item => item.id === message.id).body = body.replace('消息证据原文。', '篡改消息证据。')
  await writeFile(join(dir, 'coordination.json'), JSON.stringify(broken))
  const brokenStore = new CoordinationStore({ stateDir: dir })
  await brokenStore.load()
  const brokenInspect = inspectBinding(dir, base)
  assert.equal(brokenInspect.ok, false)
  assert.equal(brokenInspect.state, 'stale')
  assert.equal(brokenInspect.reasonCode, 'evidence.digest-mismatch')
  assert.ok(legacy.id)
})

test('AC-MESSAGE-ARCHIVE-02 结论接受因证据被拒时写明原因并保留历史，不降级为通过', async t => {
  const { dir, store } = await coordFixture(t)
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  const original = '原始证据 v1\n'
  await writeFile(join(dir, 'artifacts/report.log'), original)
  const { id, plan } = await readyCollab(store, 'G-CLAIMS')
  const actor = { kind: 'member', id: 'inst-a' }
  store.evaluateEvidence = input => ({ outcome: 'passed', goalId: 'G-CLAIMS', planId: String(input?.planId ?? ''),
    planRevision: Number(input?.planRevision ?? 0), target: String(input?.target ?? ''),
    acs: [{ acId: 'AC-TEST-1', state: 'passed', validity: 'current', evidenceRefs: ['artifact:report.log'] }] })
  const conclusion = await store.submitConclusion(id, { planId: plan.id, summary: '证据支撑的结论',
    claims: [{ id: 'V1', kind: 'verified', text: '结论成立', target: 'G-CLAIMS', verifierRole: 'verifier-b',
      evidence: [{ ref: 'artifact:report.log', sha256: sha256(original), bytes: Buffer.byteLength(original),
        recordedAt: '2026-12-20T00:00:00.000Z', goalId: 'G-CLAIMS' }] }] }, { actor })
  await writeFile(join(dir, 'artifacts/report.log'), '篡改证据 v1\n')
  const refused = await store.decideConclusion(id, conclusion.id, { accept: true, actor: { kind: 'human', id: 'u1' } })
  assert.notEqual(refused.status, 'accepted')
  assert.equal(refused.accepted, false)
  assert.equal(store.collaborationView(id).status === 'closed', false)
  assert.ok(Array.isArray(refused.rejectionHistory) && refused.rejectionHistory.length === 1)
  const entry = refused.rejectionHistory[0]
  assert.equal(entry.by.id, 'u1')
  assert.ok(entry.at)
  assert.ok(entry.blockers.some(item => item.code === 'evidence.stale' && item.reasonCode === 'evidence.digest-mismatch'
    && item.ref === 'artifact:report.log' && item.claimId === 'V1'))
  const events = store.collaborationView(id).events.filter(event => event.kind === 'conclusion.evidence-stale')
  assert.ok(events.at(-1).payload.blockers.includes('evidence.stale'))
  assert.ok(refused.submittedEvaluation && refused.submittedEvaluation.ready === true)
  // 再次拒绝追加历史，不改写旧记录。
  await store.decideConclusion(id, conclusion.id, { accept: true, actor: { kind: 'human', id: 'u1' } })
  const view = store.collaborationView(id).conclusions.find(item => item.id === conclusion.id)
  assert.equal(view.rejectionHistory.length, 2)
  assert.deepEqual(view.rejectionHistory[0].blockers, entry.blockers)
  // 恢复原件后仍可正常通过。
  await writeFile(join(dir, 'artifacts/report.log'), original)
  const accepted = await store.decideConclusion(id, conclusion.id, { accept: true, actor: { kind: 'human', id: 'u1' } })
  assert.equal(accepted.status, 'accepted')
  assert.equal(store.collaborationView(id).status, 'closed')
  assert.ok(accepted.rejectionHistory.length === 2, '通过后历史拒绝记录仍保留')
})

function gateRecord(store, goal, acId, over = {}) {
  const view = store.workflowView(store.get(goal.id))
  const ac = (view?.acs ?? []).find(item => item.id === String(acId).toUpperCase())
  return {
    acId, acDigest: ac?.digest, contractRevision: view?.contract?.revision,
    specDigest: view?.contract?.specDigest, target: view?.contract?.target,
    verifier: { kind: 'program', id: 'gates' }, method: 'npm run verify', observed: 'ok',
    result: 'passed', evidenceRefs: [GATE_REF],
    ...(ac?.evidence === 'UAT' ? { deployment: { state: 'success', commit: view?.contract?.target,
      environment: view?.contract?.environment, deploymentId: 'dep-fixture' } } : {}),
    ...over }
}
const GATE_REF = `gate-fixture-00000000-${'0'.repeat(64)}.log`
const GATE_BODY = 'all gates passed\n'
const SPEC = [
  '## UC-ARCH 归档', 'AC-ARCH-001 AC-ARCH-002 AC-ARCH-003 AC-ARCH-004 AC-ARCH-005', '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |',
  '| AC-ARCH-001 | 一 | 场景 | 动作 | 预期 | 单测 |', '| AC-ARCH-002 | 二 | 场景 | 动作 | 预期 | 单测 |',
  '| AC-ARCH-003 | 三 | 场景 | 动作 | 预期 | 契约 |', '| AC-ARCH-004 | 四 | 场景 | 动作 | 预期 | UAT |',
  '| AC-ARCH-005 | 五 | 场景 | 动作 | 预期 | 人工 |',
].join('\n')

async function goalFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'archive-goals-'))
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/arch.md'), SPEC)
  const store = new GoalStore({ stateDir: join(root, 'state') })
  await mkdir(join(store.stateDir, 'artifacts'), { recursive: true })
  await writeFile(join(store.stateDir, 'artifacts', GATE_REF), GATE_BODY)
  await store.load()
  const config = { repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'] }], defaultRepo: 'web' }
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, store, config, stateDir: join(root, 'state') }
}

test('AC-MESSAGE-ARCHIVE-02 验收台账：原件缺件/不可读/大小不符/摘要不符写明原因并拒绝通过，正常原件不变', async t => {
  const { root, store, config, stateDir } = await goalFixture(t)
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, acceptance: 'merged', workflow: { enabled: true } }] }
  const draft = await store.addDraft({ objective: '把归档流程收敛', repo: 'web', env: 'uat', scope: [] }, { repos: [{ id: 'web' }] })
  const goal = await store.open(draft, wfConfig)
  await store.refreshWorkflow(goal)
  store.engine = { state: { tickets: {}, runs: [] }, ctx: {}, goals: store, readConfig: () => ({ config: wfConfig }) }
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.importWorkflowValidations(goal, { requestId: 'archive-initial',
    records: ['AC-ARCH-001', 'AC-ARCH-002', 'AC-ARCH-003', 'AC-ARCH-004'].map(id => gateRecord(store, goal, id)) })
  await store.confirmAc(goal.id, { acId: 'AC-ARCH-005', result: 'passed', evidence: '人工核对通过' })
  await store.tick({ config: wfConfig })
  await store.tick({ config: wfConfig })
  const initial = await store.refreshWorkflow(store.get(goal.id))
  assert.equal(['passed', 'accepted-with-exceptions'].includes(initial.outcome), true)
  assert.equal(initial.acs.find(ac => ac.id === 'AC-ARCH-001').evidenceProblems, undefined)

  // 缺件：原因可查，拒绝通过。
  await rm(join(stateDir, 'artifacts', GATE_REF))
  const missingView = await store.refreshWorkflow(store.get(goal.id))
  const missingAc = missingView.acs.find(ac => ac.id === 'AC-ARCH-001')
  assert.equal(missingAc.state, 'unverified')
  assert.equal(missingAc.validity, 'missing-evidence')
  assert.ok(missingAc.evidenceProblems.some(problem => problem.ref === GATE_REF && problem.reasonCode === 'evidence.missing'))

  // 摘要不符：证据存在但内容对不上绑定摘要 → 拒绝并保留 digest-mismatch。
  const digest = sha256(GATE_BODY)
  await writeFile(join(stateDir, 'artifacts', GATE_REF), GATE_BODY)
  await store.importWorkflowValidations(store.get(goal.id), { requestId: 'archive-bound',
    records: [gateRecord(store, store.get(goal.id), 'AC-ARCH-002', { evidenceSha256: digest, evidenceBytes: Buffer.byteLength(GATE_BODY) })] })
  await writeFile(join(stateDir, 'artifacts', GATE_REF), 'ALL GATES PASSED\n')
  const digestView = await store.refreshWorkflow(store.get(goal.id))
  const digestAc = digestView.acs.find(ac => ac.id === 'AC-ARCH-002')
  assert.equal(digestAc.state, 'unverified')
  assert.ok(digestAc.evidenceProblems.some(problem => problem.ref === GATE_REF && problem.reasonCode === 'evidence.digest-mismatch'))

  // 大小不符：恢复内容后用不同字节但同摘要不可能；用只声明字节的记录验证 size-mismatch。
  await writeFile(join(stateDir, 'artifacts', GATE_REF), GATE_BODY)
  const bytes = Buffer.byteLength(GATE_BODY)
  await store.importWorkflowValidations(store.get(goal.id), { requestId: 'archive-size',
    records: [gateRecord(store, store.get(goal.id), 'AC-ARCH-003', { evidenceBytes: bytes + 10 })] })
  const sizeView = await store.refreshWorkflow(store.get(goal.id))
  const sizeAc = sizeView.acs.find(ac => ac.id === 'AC-ARCH-003')
  assert.equal(sizeAc.state, 'unverified')
  assert.ok(sizeAc.evidenceProblems.some(problem => problem.reasonCode === 'evidence.size-mismatch'))

  // 计算验收快照前证据已不可用：不能签收。
  const view = await store.refreshWorkflow(store.get(goal.id))
  assert.equal(['passed', 'accepted-with-exceptions'].includes(view.outcome), false)
  const payload = { requestId: 'archive-accept-denied', note: '核对证据，签收当前报告', expectedRevision: view.contract.revision,
    expectedTarget: view.contract.target, expectedAcceptanceDigest: view.acceptanceDigest, actor: { kind: 'human', id: 'reviewer' } }
  await assert.rejects(store.acceptWorkflow(store.get(goal.id), payload),
    error => error.httpStatus === 409 && ['goals.accept-evidence-unsettled', 'goals.accept-outcome-invalid', 'goals.accept-evidence-original-invalid'].includes(error.i18n?.code))
  assert.notEqual(store.get(goal.id).state, 'done')
  assert.notEqual(store.workflowView(store.get(goal.id)).status, 'completed')

  // 正常原件：恢复干净证据重新导入后可读且可正常签收。
  await writeFile(join(stateDir, 'artifacts', GATE_REF), GATE_BODY)
  await store.importWorkflowValidations(store.get(goal.id), { requestId: 'archive-restored',
    records: [gateRecord(store, store.get(goal.id), 'AC-ARCH-001'), gateRecord(store, store.get(goal.id), 'AC-ARCH-002'),
      gateRecord(store, store.get(goal.id), 'AC-ARCH-003'), gateRecord(store, store.get(goal.id), 'AC-ARCH-004')] })
  await store.tick({ config: wfConfig })
  await store.tick({ config: wfConfig })
  const clean = await store.refreshWorkflow(store.get(goal.id))
  assert.equal(['passed', 'accepted-with-exceptions'].includes(clean.outcome), true)
  assert.equal(clean.acs.every(ac => !ac.evidenceProblems), true)
})
