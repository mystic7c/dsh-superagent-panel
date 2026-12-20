import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SiteOwnershipStore, siteKeyOf } from './site-ownership.js'

const base = (over = {}) => ({
  repo: '/tmp/repo', path: '/tmp/repo/.worktrees/tkt_1', mode: 'write',
  ticketId: 'tkt_1', instanceId: 'inst_1', branch: 'feature/tkt_1', baseSha: 'a'.repeat(40),
  attemptId: 'attempt-1', claimId: 'claim-1', pid: 999999, ...over,
})

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'sa-sites-'))
  try { return await fn(new SiteOwnershipStore({ stateDir: dir }), dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

test('AC-WRITE-SERIALIZATION-01: readonly tasks run in parallel, writes on one site queue FIFO', () => withStore(async store => {
  const r1 = await store.claim(base({ mode: 'readonly', path: '/tmp/repo/.scenes/r1', ticketId: 'tkt_r1', instanceId: 'i_r1', branch: 'HEAD', claimId: 'ro-1' }))
  const r2 = await store.claim(base({ mode: 'readonly', path: '/tmp/repo/.scenes/r2', ticketId: 'tkt_r2', instanceId: 'i_r2', branch: 'HEAD', claimId: 'ro-2' }))
  assert.equal(r1.outcome, 'claimed')
  assert.equal(r2.outcome, 'claimed')
  assert.notEqual(r1.claim.path, r2.claim.path)
  const w1 = await store.claim(base())
  assert.equal(w1.outcome, 'claimed')
  assert.equal(w1.claim.state, 'active')
  const w2 = await store.claim(base({ ticketId: 'tkt_2', instanceId: 'inst_2', attemptId: 'attempt-2', claimId: 'claim-2' }))
  assert.equal(w2.outcome, 'queued')
  assert.equal(w2.position, 1)
  assert.deepEqual(w2.ahead.map(c => c.claimId), ['claim-1'])
  const w2again = await store.claim(base({ ticketId: 'tkt_2', instanceId: 'inst_2', attemptId: 'attempt-2', claimId: 'claim-2' }))
  assert.equal(w2again.outcome, 'queued')
  assert.equal(w2again.position, 1)
  const w1again = await store.claim(base())
  assert.equal(w1again.outcome, 'replayed')
  assert.equal(w1again.claim.claimId, 'claim-1')
  const rel = await store.release({ claimId: 'claim-1' })
  assert.equal(rel.promoted?.claimId, 'claim-2')
  assert.equal(rel.promoted.state, 'active')
  assert.equal((await store.release({ claimId: 'claim-1' })).promoted, null)
  const view = store.view()
  const item = view.items.find(entry => entry.path === '/tmp/repo/.worktrees/tkt_1')
  assert.equal(item.claim.claimId, 'claim-2')
  assert.deepEqual(item.claim.attemptId, 'attempt-2')
  assert.equal(store.view().items.filter(entry => entry.mode === 'readonly').length, 2)
}))

test('AC-WRITE-SERIALIZATION-01: incomplete ownership is rejected and never guessed', () => withStore(async store => {
  for (const field of ['ticketId', 'instanceId', 'branch', 'baseSha', 'repo', 'path', 'mode', 'attemptId', 'claimId']) {
    await assert.rejects(() => store.claim(base({ [field]: '' })), error => error.code === 'site.claim-invalid')
  }
  await assert.rejects(() => store.claim(base({ mode: 'shared' })), error => error.code === 'site.claim-invalid')
  await assert.rejects(() => store.claim(base({ baseSha: 'xyz' })), error => error.code === 'site.claim-invalid')
  assert.equal(store.view().items.length, 0)
  await store.claim(base())
  const conflict = await store.claim(base({ claimId: 'claim-x', baseSha: 'b'.repeat(40) }))
  assert.equal(conflict.outcome, 'queued')
}))

test('AC-WRITE-SERIALIZATION-02: crash recovery marks unknown, keeps site and queue, reconcile needs snapshot+reason and is idempotent', () => withStore(async (store, dir) => {
  await store.claim(base())
  await store.claim(base({ ticketId: 'tkt_2', instanceId: 'inst_2', attemptId: 'attempt-2', claimId: 'claim-2' }))
  const recovered = await store.recover({ observe: async () => 'unknown' })
  assert.equal(recovered.unknown.length, 1)
  assert.equal(recovered.unknown[0].claimId, 'claim-1')
  const view = store.view()
  const item = view.items[0]
  assert.equal(item.state, 'unknown')
  assert.equal(item.claim.state, 'unknown')
  assert.equal(item.queue.length, 1)
  assert.ok(item.retained)
  // Re-open from disk: unknown and queue remain, no duplicate claim/promotion.
  const reopened = new SiteOwnershipStore({ stateDir: dir })
  await reopened.load()
  const again = await reopened.claim(base())
  assert.equal(again.outcome, 'unknown')
  assert.equal(again.claim.claimId, 'claim-1')
  const recoveredAgain = await reopened.recover({ observe: async () => 'unknown' })
  assert.equal(recoveredAgain.unknown.length, 1)
  assert.equal(reopened.view().items[0].queue.length, 1)
  // Reconciliation guards.
  const rev = reopened.view().revision
  await assert.rejects(() => reopened.reconcile({ claimId: 'claim-1', outcome: 'released', reason: '' }), error => error.code === 'site.reason-required')
  await assert.rejects(() => reopened.reconcile({ claimId: 'claim-1', outcome: 'deleted', reason: 'x' }), error => error.code === 'site.outcome-invalid')
  await assert.rejects(() => reopened.reconcile({ claimId: 'claim-1', outcome: 'released', reason: 'x', expectedRevision: rev + 5 }), error => error.code === 'site.revision-conflict')
  const ok = await reopened.reconcile({ claimId: 'claim-1', outcome: 'released', reason: 'checked process dead', actor: { kind: 'operator', id: 'u1' },
    requestId: 'req-1', expectedRevision: rev })
  assert.equal(ok.claim.state, 'released')
  assert.equal(ok.promoted?.claimId, 'claim-2')
  assert.equal(ok.decision.reason, 'checked process dead')
  const replay = await reopened.reconcile({ claimId: 'claim-1', outcome: 'released', reason: 'checked process dead', actor: { kind: 'operator', id: 'u1' },
    requestId: 'req-1' })
  assert.equal(replay.replayed, true)
  assert.equal(reopened.view().items[0].claim.claimId, 'claim-2')
  await assert.rejects(() => reopened.reconcile({ claimId: 'claim-2', outcome: 'released', reason: 'bad rev', expectedRevision: rev }), error => error.code === 'site.revision-conflict')
}))

test('AC-WRITE-SERIALIZATION-02: recovery only releases confirmed not-started/finished and promotes FIFO once', () => withStore(async (store, dir) => {
  await store.claim(base())
  await store.claim(base({ ticketId: 'tkt_2', instanceId: 'inst_2', attemptId: 'attempt-2', claimId: 'claim-2' }))
  const rec = await store.recover({ observe: async claim => claim.claimId === 'claim-1' ? 'not-started' : 'unknown' })
  assert.equal(rec.released.length, 1)
  assert.equal(rec.promoted.length, 1)
  assert.equal(rec.promoted[0].claimId, 'claim-2')
  assert.equal(store.view().items[0].claim.claimId, 'claim-2')
  const rec2 = await store.recover({ observe: async () => 'finished' })
  assert.equal(rec2.consumed.length, 1)
  assert.equal(store.view().items[0].claim, null)
  const reopened = new SiteOwnershipStore({ stateDir: dir })
  await reopened.load()
  assert.equal(reopened.view().items[0].claim, null)
  assert.equal(reopened.view().history.length, 2)
}))

test('siteKeyOf normalizes paths', () => {
  assert.equal(siteKeyOf('/tmp/repo', '/tmp/repo/.worktrees/tkt_1/'), siteKeyOf('/tmp/repo', '/tmp/repo/.worktrees/tkt_1'))
})

test('AC-WRITE-SERIALIZATION-02: reconcile replay never re-promotes or returns a promoted claim', () => withStore(async (store, dir) => {
  await store.claim(base())
  await store.claim(base({ ticketId: 'tkt_2', instanceId: 'inst_2', attemptId: 'attempt-2', claimId: 'claim-2' }))
  await store.recover({ observe: async () => 'unknown' })
  const rev = store.view().revision
  const first = await store.reconcile({ claimId: 'claim-1', outcome: 'released', reason: 'confirmed dead',
    actor: { kind: 'operator', id: 'u1' }, requestId: 'req-replay', expectedRevision: rev })
  assert.equal(first.promoted?.claimId, 'claim-2')
  // Another ticket queues behind the newly promoted claim, then the same request is replayed.
  const third = await store.claim(base({ ticketId: 'tkt_3', instanceId: 'inst_3', attemptId: 'attempt-3', claimId: 'claim-3' }))
  assert.equal(third.outcome, 'queued')
  const historyBefore = store.view().history.length
  const replay = await store.reconcile({ claimId: 'claim-1', outcome: 'released', reason: 'confirmed dead',
    actor: { kind: 'operator', id: 'u1' }, requestId: 'req-replay' })
  assert.equal(replay.replayed, true)
  assert.equal(replay.promoted, null)
  assert.equal(store.view().items[0].claim.claimId, 'claim-2')
  assert.equal(store.view().items[0].queue.length, 1)
  assert.equal(store.view().history.length, historyBefore)
  const reopened = new SiteOwnershipStore({ stateDir: dir })
  await reopened.load()
  assert.equal(reopened.view().items[0].claim.claimId, 'claim-2')
}))

test('AC-WRITE-SERIALIZATION-02: unreadable ledger projects as unavailable instead of empty', () => withStore(async (store, dir) => {
  await writeFile(join(dir, 'sites.json'), '{not-json')
  await assert.rejects(() => store.load())
  const view = store.view()
  assert.equal(view.available, false)
  assert.ok(view.readProblem)
  assert.deepEqual(view.items, [])
  const { workflowSitesProjection } = await import('./goals.js')
  const projected = workflowSitesProjection({ sites: store }, { id: 'G-1' })
  assert.equal(projected.available, false)
  assert.ok(projected.readProblem)
  assert.equal(projected.readProblemI18n?.code, 'goals.sites-unreadable')
  assert.deepEqual(projected.items, [])
}))

test('AC-WRITE-SERIALIZATION-01: queue promotion skips ineligible tickets and remand rolls an active claim back', () => withStore(async store => {
  await store.claim(base())
  await store.claim(base({ ticketId: 'tkt_2', instanceId: 'inst_2', attemptId: 'attempt-2', claimId: 'claim-2' }))
  await store.claim(base({ ticketId: 'tkt_3', instanceId: 'inst_3', attemptId: 'attempt-3', claimId: 'claim-3' }))
  const released = await store.release({ claimId: 'claim-1', accept: claim => claim.ticketId !== 'tkt_2' })
  assert.equal(released.promoted?.claimId, 'claim-3')
  assert.equal(store.view().history.some(entry => entry.claimId === 'claim-2' && entry.state === 'released' && entry.skipped), true)
  assert.equal(store.view().items[0].claim.claimId, 'claim-3')
  // Remanding puts the already-promoted claim back at the head of the queue, idempotently.
  const remanded = await store.remand({ claimId: 'claim-3', reason: 'dispatch paused' })
  assert.equal(remanded.claim.state, 'queued')
  assert.equal(store.view().items[0].claim, null)
  assert.equal(store.view().items[0].queue[0].claimId, 'claim-3')
  const again = await store.remand({ claimId: 'claim-3', reason: 'dispatch paused' })
  assert.equal(again.already, true)
  assert.equal(store.view().items[0].queue.length, 1)
  const resumed = await store.promoteQueued({ accept: () => true })
  assert.equal(resumed.promoted[0].claimId, 'claim-3')
  assert.equal(store.view().items[0].claim.state, 'active')
  assert.deepEqual((await store.promoteQueued({ accept: () => true })).promoted, [])
}))
