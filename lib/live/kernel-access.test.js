import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { goalAccessStatus, canCancelRequiredTask } from './goal-access.js'

const CLI = fileURLToPath(new URL('../../scripts/kernel-control.mjs', import.meta.url))
const isCode = code => error => error?.code === code
const EMPTY_POLICY = { version: 1, goals: {} }
const SHA256 = /^sha256:[0-9a-f]{64}$/

const canonicalJson = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}
const digestOf = value => `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`

async function writeTree(root, files) {
  for (const [rel, value] of Object.entries(files)) {
    if (value === undefined) continue
    const path = join(root, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
}

async function fixture(t, { files = {}, migrate = true, initialize = true } = {}) {
  const source = await mkdtemp(join(tmpdir(), 'kernel-access-source-'))
  const target = await mkdtemp(join(tmpdir(), 'kernel-access-target-'))
  const inputs = await mkdtemp(join(tmpdir(), 'kernel-access-inputs-'))
  t.after(async () => {
    await rm(source, { recursive: true, force: true })
    await rm(target, { recursive: true, force: true })
    await rm(inputs, { recursive: true, force: true })
  })
  await writeTree(source, {
    'live.json': { enabled: false, paused: false, repos: [{ id: 'web', name: 'Web', baseBranch: 'dev',
      gitlab: { targetBranch: 'dev' } }], octo: { watchChatIds: [] } },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, tickets: {}, runs: [] },
    'goals.json': { version: 1, next: 1, goals: [], pending: {} },
    ...files,
  })
  let store
  if (initialize) {
    store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
    const control = new KernelControl(store)
    if (migrate) {
      const migrated = await control.migrateLegacy(source)
      assert.equal(migrated.ok, true, JSON.stringify(migrated))
    }
    store.close()
  }
  const open = async () => {
    const opened = await openKernelStore({ root: target, mode: 'independent' })
    return { store: opened, control: new KernelControl(opened) }
  }
  const invoke = (...args) => spawnSync(process.execPath, [CLI, target, ...args], { encoding: 'utf8', timeout: 30000 })
  const writeInput = async (name, value, options = {}) => {
    const path = join(inputs, name)
    const text = options.raw !== undefined ? options.raw : `${JSON.stringify(value)}\n`
    await writeFile(path, text, { mode: options.mode ?? 0o600 })
    if (options.chmod !== undefined) await chmod(path, options.chmod)
    return path
  }
  return { source, target, inputs, open, invoke, writeInput }
}

const cliJson = result => JSON.parse(result.stdout.trim())
const cliError = result => {
  const line = result.stderr.trim().split('\n').filter(item => item.trim().startsWith('{')).at(-1)
  return line ? JSON.parse(line) : { error: 'NO_JSON_ERROR', message: result.stderr }
}
const policyInput = (policy, operator = 'alice', reason = 'change access') => ({ operator, reason, policy })
const runtimePaths = target => {
  const dir = join(target, 'legacy/runtime/state')
  return {
    dir,
    policy: join(dir, 'goal-access.json'),
    ledger: join(dir, 'goal-access-ledger.json'),
    journal: join(dir, '.goal-access-journal.json'),
  }
}

test('AC-KERNEL-ACCESS-01 access-show/access-set grant, tighten, restore, cancellers, idempotency and restart', async t => {
  const f = await fixture(t)
  const { store, control } = await f.open()
  try {
    const initial = await control.accessShow()
    assert.deepEqual(initial.policy, EMPTY_POLICY)
    assert.equal(initial.source, null)
    assert.equal(initial.revision, 0)
    assert.deepEqual(initial.audits, [])
    assert.match(initial.digest, SHA256)
    assert.equal(initial.digest, digestOf(EMPTY_POLICY))

    const granted = await control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['b', 'a'] } }, 'alice', 'grant G-1'))
    assert.equal(granted.changed, true)
    assert.equal(granted.revision, 1)
    assert.equal(granted.source, 'legacy/runtime/state/goal-access.json')
    assert.deepEqual(granted.policy, { version: 1, goals: { 'G-1': ['a', 'b'] } })
    assert.match(granted.digest, SHA256)
    assert.equal(granted.digest, digestOf(granted.policy))
    assert.equal(granted.audit.revision, 1)
    assert.equal(granted.audit.operator, 'alice')
    assert.equal(granted.audit.reason, 'grant G-1')
    assert.equal(granted.audit.beforeDigest, initial.digest)
    assert.equal(granted.audit.afterDigest, granted.digest)
    assert.equal(granted.audit.prevDigest, null)
    assert.match(granted.audit.digest, SHA256)
    assert.equal(typeof granted.audit.at, 'string')
    assert.ok(!Number.isNaN(Date.parse(granted.audit.at)))
    assert.deepEqual(granted.audits, [granted.audit])
    const paths = runtimePaths(f.target)
    assert.equal((await stat(paths.policy)).mode & 0o777, 0o600)
    assert.equal(existsSync(join(f.target, 'goal-access.json')), false)
    assert.equal(existsSync(join(f.target, 'legacy/state/goal-access.json')), false)
    const ledger1 = JSON.parse(await readFile(paths.ledger, 'utf8'))
    assert.equal(ledger1.version, 1)
    assert.equal(ledger1.revision, 1)
    assert.equal(ledger1.policyDigest, granted.digest)
    assert.deepEqual(ledger1.entries, [granted.audit])
    const firstLedgerText = await readFile(paths.ledger, 'utf8')
    const firstEntryText = JSON.stringify(granted.audit)

    const shown = await control.accessShow()
    assert.deepEqual(shown.policy, granted.policy)
    assert.equal(shown.revision, 1)
    assert.equal(shown.digest, granted.digest)
    assert.equal(shown.source, 'legacy/runtime/state/goal-access.json')
    assert.deepEqual(shown.audits, [granted.audit])

    // Equivalent canonical policy with different peer order is idempotent and writes nothing.
    const idempotent = await control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['a', 'b'] } }, 'bob', 'same'))
    assert.equal(idempotent.changed, false)
    assert.equal(idempotent.revision, 1)
    assert.equal(idempotent.audit, null)
    assert.deepEqual(idempotent.audits, [granted.audit])
    assert.deepEqual(idempotent.policy, granted.policy)
    assert.equal(await readFile(paths.ledger, 'utf8'), firstLedgerText)

    // Tighten.
    const tightened = await control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['a'] } }, 'alice', 'tighten'))
    assert.equal(tightened.changed, true)
    assert.equal(tightened.revision, 2)
    assert.equal(tightened.audit.beforeDigest, granted.digest)
    assert.equal(tightened.audit.afterDigest, tightened.digest)
    assert.equal(tightened.audit.prevDigest, granted.audit.digest)
    assert.equal(tightened.audits.length, 2)
    assert.equal(JSON.stringify(tightened.audits[0]), firstEntryText)

    // Restore unlimited via goals:{}.
    const restored = await control.accessSet(policyInput({ version: 1, goals: {} }, 'alice', 'unlimited'))
    assert.equal(restored.changed, true)
    assert.equal(restored.revision, 3)
    assert.deepEqual(restored.policy, EMPTY_POLICY)
    assert.equal(restored.digest, initial.digest)

    // requiredTaskCancellers validation, inheritance, and explicit clear.
    const withCancellers = await control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['a'] },
      requiredTaskCancellers: { 'G-1': ['z', 'a'] } }, 'alice', 'cancellers'))
    assert.equal(withCancellers.changed, true)
    assert.equal(withCancellers.revision, 4)
    assert.deepEqual(withCancellers.policy.requiredTaskCancellers, { 'G-1': ['a', 'z'] })
    const inherited = await control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['a'] } }, 'alice', 'inherit'))
    assert.equal(inherited.changed, false)
    assert.equal(inherited.revision, 4)
    assert.deepEqual(inherited.policy.requiredTaskCancellers, { 'G-1': ['a', 'z'] })
    const cleared = await control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['a'] },
      requiredTaskCancellers: {} }, 'alice', 'clear cancellers'))
    assert.equal(cleared.changed, true)
    assert.equal(cleared.revision, 5)
    assert.equal(Object.hasOwn(cleared.policy, 'requiredTaskCancellers'), false)

    const verified = await control.verifyMigration()
    assert.equal(verified.ok, true)
    assert.equal(JSON.stringify(cleared.audits[0]), firstEntryText)
    assert.equal(cleared.audits.length, 5)
  } finally { store.close() }

  const reopened = await f.open()
  try {
    const shown = await reopened.control.accessShow()
    assert.equal(shown.revision, 5)
    assert.equal(shown.audits.length, 5)
    assert.equal(shown.audits[0].operator, 'alice')
    assert.deepEqual(shown.policy, { version: 1, goals: { 'G-1': ['a'] } })
  } finally { reopened.store.close() }

  const cli = f.invoke('access-show')
  assert.equal(cli.status, 0, cli.stderr)
  const cliShown = cliJson(cli)
  assert.equal(cliShown.revision, 5)
  assert.equal(cliShown.audits.length, 5)
  assert.equal(cliShown.source, 'legacy/runtime/state/goal-access.json')
})

test('AC-KERNEL-ACCESS-01 rejects bad input structures, metadata, peers and unsafe CLI input files', async t => {
  const f = await fixture(t)
  const { store, control } = await f.open()
  const badInputs = [
    null, [], {},
    { operator: 'a', reason: 'r' },
    { operator: 'a', policy: EMPTY_POLICY },
    { reason: 'r', policy: EMPTY_POLICY },
    { operator: '   ', reason: 'r', policy: EMPTY_POLICY },
    { operator: 'a', reason: '  ', policy: EMPTY_POLICY },
    { operator: 1, reason: 'r', policy: EMPTY_POLICY },
    { operator: 'a', reason: 2, policy: EMPTY_POLICY },
    { operator: 'a', reason: 'r', policy: EMPTY_POLICY, extra: true },
    { operator: 'a', reason: 'r', policy: null },
    { operator: 'a', reason: 'r', policy: { version: 2, goals: {} } },
    { operator: 'a', reason: 'r', policy: { version: 1 } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: [] } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: 'bad' } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { 'G-1': 'a' } } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { 'G-1': [1] } } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { 'G-1': [' a'] } } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { 'G-1': ['a '] } } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { 'G-1': [''] } } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { 'G-1': ['a', 'a'] } } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { '  ': ['a'] } } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: { 'G-1': ['a'] }, unknown: true } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: {}, requiredTaskCancellers: 'bad' } },
    { operator: 'a', reason: 'r', policy: { version: 1, goals: {}, requiredTaskCancellers: { 'G-1': ['a', 'a'] } } },
  ]
  try {
    for (const input of badInputs) {
      await assert.rejects(control.accessSet(input), isCode('KERNEL_ACCESS_INPUT_INVALID'))
    }
    const unchanged = await control.accessShow()
    assert.equal(unchanged.revision, 0)
    assert.deepEqual(unchanged.audits, [])
  } finally { store.close() }

  const valid = policyInput({ version: 1, goals: { 'G-1': ['a'] } })
  const cases = [
    ['relative.json', f.writeInput('valid.json', valid), { relative: true }],
    ['symlink.json', await (async () => {
      const real = await f.writeInput('real.json', valid)
      const link = join(f.inputs, 'link.json')
      await symlink(real, link)
      return link
    })()],
    ['group-writable.json', f.writeInput('writable.json', valid, { chmod: 0o660 })],
    ['oversize.json', f.writeInput('oversize.json', valid, { raw: JSON.stringify({ ...valid, reason: 'x'.repeat(70 * 1024) }) })],
    ['malformed.json', f.writeInput('malformed.json', undefined, { raw: '{' })],
    ['unknown-field.json', f.writeInput('unknown.json', { ...valid, extra: 1 })],
    ['missing-operator.json', f.writeInput('missing.json', { reason: 'r', policy: EMPTY_POLICY })],
    ['directory.json', f.inputs],
  ]
  for (const [label, maybePath, options = {}] of cases) {
    const path = options.relative ? 'relative.json' : await maybePath
    const result = f.invoke('access-set', path)
    assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`)
    assert.equal(cliError(result).error, 'KERNEL_ACCESS_INPUT_INVALID', label)
  }
  const shown = f.invoke('access-show')
  assert.equal(shown.status, 0, shown.stderr)
  assert.equal(cliJson(shown).revision, 0)

  const good = await f.writeInput('good.json', valid)
  const ok = f.invoke('access-set', good)
  assert.equal(ok.status, 0, ok.stderr)
  const out = cliJson(ok)
  assert.equal(out.changed, true)
  assert.equal(out.revision, 1)
  assert.equal(out.audit.operator, 'alice')
})

test('AC-KERNEL-ACCESS-01 CLI rejects a FIFO input without blocking on open or read', async t => {
  if (process.platform === 'win32') {
    t.skip('mkfifo unavailable')
    return
  }
  const f = await fixture(t)
  const fifo = join(f.inputs, 'pipe.json')
  const made = spawnSync('mkfifo', [fifo])
  assert.equal(made.status, 0, `mkfifo failed: ${made.stderr}`)
  const started = Date.now()
  const result = spawnSync(process.execPath, [CLI, f.target, 'access-set', fifo], { encoding: 'utf8', timeout: 5000 })
  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 1, `status=${result.status} signal=${result.signal}`)
  assert.equal(cliError(result).error, 'KERNEL_ACCESS_INPUT_INVALID')
  assert.ok(Date.now() - started < 5000)
})

test('AC-KERNEL-ACCESS-01 enforces controller lock, migration guards, shadowing, corrupt state and journal recovery', async t => {
  // Unmigrated directory is rejected without creating runtime state.
  const fresh = await fixture(t, { migrate: false })
  const freshOpen = await fresh.open()
  try {
    await assert.rejects(freshOpen.control.accessShow(), isCode('KERNEL_LEGACY_NOT_MIGRATED'))
    await assert.rejects(freshOpen.control.accessSet(policyInput(EMPTY_POLICY)), isCode('KERNEL_LEGACY_NOT_MIGRATED'))
    assert.equal(existsSync(join(fresh.target, 'legacy/runtime')), false)
  } finally { freshOpen.store.close() }
  const freshShow = fresh.invoke('access-show')
  assert.equal(freshShow.status, 1)
  assert.equal(cliError(freshShow).error, 'KERNEL_LEGACY_NOT_MIGRATED')
  const freshGood = await fresh.writeInput('fresh.json', policyInput(EMPTY_POLICY))
  const freshSet = fresh.invoke('access-set', freshGood)
  assert.equal(freshSet.status, 1)
  assert.equal(cliError(freshSet).error, 'KERNEL_LEGACY_NOT_MIGRATED')
  assert.equal(existsSync(join(fresh.target, 'legacy/runtime')), false)

  // Rolled-back directory is rejected with the existing rollback error.
  const rolled = await fixture(t)
  const rolledOpen = await rolled.open()
  try {
    rolledOpen.control.rollbackMigration('回滚测试')
    await assert.rejects(rolledOpen.control.accessShow(), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
    await assert.rejects(rolledOpen.control.accessSet(policyInput(EMPTY_POLICY)), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
    assert.equal(existsSync(join(rolled.target, 'legacy/runtime')), false)
  } finally { rolledOpen.store.close() }
  const rolledShow = rolled.invoke('access-show')
  assert.equal(rolledShow.status, 1)
  assert.equal(cliError(rolledShow).error, 'KERNEL_MIGRATION_ROLLED_BACK')

  // Single controller lock: a second control command cannot bypass exclusive ownership.
  const f = await fixture(t)
  const locked = await f.open()
  try {
    const busyShow = f.invoke('access-show')
    assert.equal(busyShow.status, 1)
    assert.equal(cliError(busyShow).error, 'KERNEL_BUSY')
    const busyInput = await f.writeInput('busy.json', policyInput({ version: 1, goals: { 'G-1': [] } }))
    const busySet = f.invoke('access-set', busyInput)
    assert.equal(busySet.status, 1)
    assert.equal(cliError(busySet).error, 'KERNEL_BUSY')
    // Root policy shadows the runtime copy while the store stays open.
    const rootPolicy = join(f.target, 'goal-access.json')
    await writeFile(rootPolicy, `${JSON.stringify({ version: 1, goals: { 'G-1': ['root'] } })}\n`, { mode: 0o600 })
    const shadowShow = await locked.control.accessShow()
    assert.equal(shadowShow.source, 'goal-access.json')
    assert.equal(shadowShow.revision, 0)
    assert.deepEqual(shadowShow.audits, [])
    assert.deepEqual(shadowShow.policy, { version: 1, goals: { 'G-1': ['root'] } })
    await assert.rejects(locked.control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['other'] } })),
      isCode('KERNEL_ACCESS_SHADOWED'))
    assert.equal(existsSync(runtimePaths(f.target).policy), false)
    const sameAsRoot = await locked.control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['root'] } }))
    assert.equal(sameAsRoot.changed, false)
    assert.equal(sameAsRoot.revision, 0)
    assert.equal(existsSync(runtimePaths(f.target).policy), false)
    await rm(rootPolicy)
    const afterShadow = await locked.control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['a'] } }))
    assert.equal(afterShadow.changed, true)
    assert.equal(afterShadow.revision, 1)
  } finally { locked.store.close() }
  await assert.rejects(locked.control.accessShow(), isCode('KERNEL_CLOSED'))
  await assert.rejects(locked.control.accessSet(policyInput(EMPTY_POLICY)), isCode('KERNEL_CLOSED'))

  // Root override also shadows the runtime copy across process restart and CLI commands; it is never overwritten.
  const shadowCli = await fixture(t)
  const shadowOpen = await shadowCli.open()
  try {
    await shadowOpen.control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['runtime'] } }))
  } finally { shadowOpen.store.close() }
  const shadowRoot = join(shadowCli.target, 'goal-access.json')
  await writeFile(shadowRoot, `${JSON.stringify({ version: 1, goals: { 'G-1': ['root'] } })}\n`, { mode: 0o600 })
  const shadowShow = shadowCli.invoke('access-show')
  assert.equal(shadowShow.status, 0, shadowShow.stderr)
  const shadowShown = cliJson(shadowShow)
  assert.equal(shadowShown.source, 'goal-access.json')
  assert.equal(shadowShown.revision, 0)
  assert.deepEqual(shadowShown.audits, [])
  assert.deepEqual(shadowShown.policy, { version: 1, goals: { 'G-1': ['root'] } })
  const shadowInput = await shadowCli.writeInput('shadow.json', policyInput({ version: 1, goals: { 'G-1': ['other'] } }))
  const shadowSet = shadowCli.invoke('access-set', shadowInput)
  assert.equal(shadowSet.status, 1)
  assert.equal(cliError(shadowSet).error, 'KERNEL_ACCESS_SHADOWED')
  const runtimeStill = JSON.parse(await readFile(runtimePaths(shadowCli.target).policy, 'utf8'))
  assert.deepEqual(runtimeStill, { version: 1, goals: { 'G-1': ['runtime'] } })
  await rm(shadowRoot)
  const runtimeShow = shadowCli.invoke('access-show')
  assert.equal(runtimeShow.status, 0, runtimeShow.stderr)
  assert.equal(cliJson(runtimeShow).source, 'legacy/runtime/state/goal-access.json')
  assert.equal(cliJson(runtimeShow).revision, 1)

  // Corrupt policy, ledger and policy/ledger mismatch fail closed; pending journals recover or refuse.
  const c = await fixture(t)
  const open = await c.open()
  try {
    const paths = runtimePaths(c.target)
    const rev1 = await open.control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['a'] } }))
    assert.equal(rev1.revision, 1)
    const policy1Text = await readFile(paths.policy, 'utf8')
    const ledger1Text = await readFile(paths.ledger, 'utf8')
    const entry1 = rev1.audit
    const d1 = rev1.digest

    await writeFile(paths.policy, '{', { mode: 0o600 })
    await assert.rejects(open.control.accessShow(), isCode('KERNEL_ACCESS_POLICY_CORRUPT'))
    await assert.rejects(open.control.accessSet(policyInput({ version: 1, goals: {} })), isCode('KERNEL_ACCESS_POLICY_CORRUPT'))
    assert.equal(await readFile(paths.policy, 'utf8'), '{')
    await writeFile(paths.policy, policy1Text, { mode: 0o600 })

    await writeFile(paths.ledger, '{', { mode: 0o600 })
    await assert.rejects(open.control.accessShow(), isCode('KERNEL_ACCESS_LEDGER_CORRUPT'))
    await assert.rejects(open.control.accessSet(policyInput({ version: 1, goals: {} })), isCode('KERNEL_ACCESS_LEDGER_CORRUPT'))
    const tampered = JSON.parse(ledger1Text)
    tampered.entries[0].operator = 'mallory'
    await writeFile(paths.ledger, `${JSON.stringify(tampered)}\n`, { mode: 0o600 })
    await assert.rejects(open.control.accessShow(), isCode('KERNEL_ACCESS_LEDGER_CORRUPT'))
    await writeFile(paths.ledger, ledger1Text, { mode: 0o600 })

    const policy2 = { version: 1, goals: { 'G-1': ['b'] } }
    await writeFile(paths.policy, `${JSON.stringify(policy2)}\n`, { mode: 0o600 })
    await assert.rejects(open.control.accessShow(), isCode('KERNEL_ACCESS_LEDGER_CORRUPT'))
    await writeFile(paths.policy, policy1Text, { mode: 0o600 })

    await writeFile(paths.journal, '{', { mode: 0o600 })
    await assert.rejects(open.control.accessShow(), isCode('KERNEL_ACCESS_RECOVERY_REQUIRED'))
    await assert.rejects(open.control.accessSet(policyInput({ version: 1, goals: {} })), isCode('KERNEL_ACCESS_RECOVERY_REQUIRED'))
    await rm(paths.journal)

    const d2 = digestOf(policy2)
    const entry2 = {
      revision: 2, at: '2026-12-19T00:00:00.000Z', operator: 'ops', reason: 'journal crash',
      beforeDigest: d1, afterDigest: d2, prevDigest: entry1.digest,
    }
    entry2.digest = digestOf(entry2)
    const journal = { version: 1, beforeDigest: d1, afterDigest: d2, policy: policy2, entry: entry2 }
    const writeJournal = () => writeFile(paths.journal, `${JSON.stringify(journal)}\n`, { mode: 0o600 })

    // Crash before policy replace: journal is discarded, revision stays 1.
    await writeJournal()
    const rollback = await open.control.accessShow()
    assert.equal(rollback.revision, 1)
    assert.deepEqual(rollback.audits, [entry1])
    assert.equal(existsSync(paths.journal), false)
    assert.equal(await readFile(paths.policy, 'utf8'), policy1Text)

    // Crash after policy replace and before ledger replace: journal completes the ledger once.
    await writeJournal()
    await writeFile(paths.policy, `${JSON.stringify(policy2)}\n`, { mode: 0o600 })
    const completed = await open.control.accessShow()
    assert.equal(completed.revision, 2)
    assert.equal(completed.digest, d2)
    assert.deepEqual(completed.policy, policy2)
    assert.deepEqual(completed.audits, [entry1, entry2])
    assert.equal(existsSync(paths.journal), false)
    const ledger2 = JSON.parse(await readFile(paths.ledger, 'utf8'))
    assert.equal(ledger2.revision, 2)
    assert.equal(ledger2.policyDigest, d2)
    assert.deepEqual(ledger2.entries, [entry1, entry2])

    // Crash after both replaces but before journal removal: replay is idempotent, no duplicate audit.
    await writeJournal()
    const replayed = await open.control.accessShow()
    assert.equal(replayed.revision, 2)
    assert.equal(replayed.audits.length, 2)
    assert.equal(existsSync(paths.journal), false)

    // Third policy digest while a journal is pending fails closed without overwriting.
    const policy3 = { version: 1, goals: { 'G-1': ['c'] } }
    await writeJournal()
    await writeFile(paths.policy, `${JSON.stringify(policy3)}\n`, { mode: 0o600 })
    await assert.rejects(open.control.accessShow(), isCode('KERNEL_ACCESS_RECOVERY_REQUIRED'))
    await assert.rejects(open.control.accessSet(policyInput({ version: 1, goals: {} })), isCode('KERNEL_ACCESS_RECOVERY_REQUIRED'))
    assert.equal(JSON.parse(await readFile(paths.policy, 'utf8')).goals['G-1'][0], 'c')
    assert.equal(existsSync(paths.journal), true)
  } finally { open.store.close() }
})

test('AC-KERNEL-ACCESS-01 snapshot baseline stays revision 0 until an actual change and concurrent sets serialize', async t => {
  const snapshotPolicy = { version: 1, goals: { 'G-1': ['owner'] } }
  const baseline = await fixture(t, { files: { 'goal-access.json': snapshotPolicy } })
  const snapshotBytes = await readFile(join(baseline.target, 'legacy/state/goal-access.json'))
  const opened = await baseline.open()
  try {
    const shown = await opened.control.accessShow()
    assert.equal(shown.source, 'legacy/state/goal-access.json')
    assert.equal(shown.revision, 0)
    assert.deepEqual(shown.audits, [])
    assert.deepEqual(shown.policy, { version: 1, goals: { 'G-1': ['owner'] } })
    assert.equal(existsSync(join(baseline.target, 'legacy/runtime')), false)
    const unchanged = await opened.control.accessSet(policyInput(snapshotPolicy))
    assert.equal(unchanged.changed, false)
    assert.equal(unchanged.revision, 0)
    assert.equal(unchanged.source, 'legacy/state/goal-access.json')
    assert.equal(existsSync(join(baseline.target, 'legacy/runtime')), false)
    assert.equal(opened.control.rollbackMigration('尚无迁移后事实').state, 'rolled_back')
  } finally { opened.store.close() }
  const reopenedRolled = await baseline.open()
  try {
    await assert.rejects(reopenedRolled.control.accessShow(), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
  } finally { reopenedRolled.store.close() }

  const rollbackCheck = await fixture(t, { files: { 'goal-access.json': snapshotPolicy } })
  const changed = await rollbackCheck.open()
  try {
    const result = await changed.control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['owner'], 'G-2': [] } }))
    assert.equal(result.changed, true)
    assert.equal(result.revision, 1)
    assert.equal(result.source, 'legacy/runtime/state/goal-access.json')
    assert.deepEqual(await readFile(join(rollbackCheck.target, 'legacy/state/goal-access.json')), snapshotBytes)
    await assert.rejects(async () => changed.control.rollbackMigration('不应允许'),
      isCode('KERNEL_ROLLBACK_BLOCKED'))
    const results = await Promise.all([
      changed.control.accessSet(policyInput({ version: 1, goals: { 'G-1': ['owner'] } }, 'op1', 'first')),
      changed.control.accessSet(policyInput({ version: 1, goals: { 'G-1': [] } }, 'op2', 'second')),
    ])
    assert.deepEqual(results.map(item => item.revision), [2, 3])
    assert.ok(results.every(item => item.changed === true))
    const final = await changed.control.accessShow()
    assert.equal(final.revision, 3)
    assert.deepEqual(final.audits.map(entry => entry.revision), [1, 2, 3])
    assert.deepEqual(final.policy, { version: 1, goals: { 'G-1': [] } })
  } finally { changed.store.close() }
})

test('AC-KERNEL-ACCESS-02 access-set enforces immediate HTTP boundaries, restart persistence and canceller semantics', async t => {
  const { apply } = await import('../../index.js')
  const goals = [
    { id: 'G-000001', objective: '私有目标', repo: 'web', state: 'active', phase: 'testing', round: 1,
      specs: { path: 'x', digest: 'd1', acCount: 1, acIds: ['AC-1'] }, doneWhen: [], acResults: {}, acSources: {},
      acEvidence: {}, issues: [], activity: [] },
    { id: 'G-000002', objective: '公开目标', repo: 'web', state: 'active', phase: 'testing', round: 1,
      specs: { path: 'y', digest: 'd2', acCount: 1, acIds: ['AC-2'] }, doneWhen: [], acResults: {}, acSources: {},
      acEvidence: {}, issues: [], activity: [] },
  ]
  const tickets = {
    tkt_priv: { id: 'tkt_priv', title: '私有工单', status: 'merged', repoId: 'web', goalId: 'G-000001', links: {} },
    tkt_pub: { id: 'tkt_pub', title: '公开工单', status: 'merged', repoId: 'web', goalId: 'G-000002', links: {} },
  }
  const f = await fixture(t, {
    files: {
      'goals.json': { version: 1, next: 3, goals, pending: {} },
      'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, tickets,
        runs: [{ id: 'run_priv', ticketId: 'tkt_priv', goalId: 'G-000001' }] },
    },
  })
  const rootFilesBefore = (await readdir(f.target)).sort()
  const snapshotBefore = {
    liveState: await readFile(join(f.target, 'legacy/state/live-state.json')),
    goals: await readFile(join(f.target, 'legacy/state/goals.json')),
    manifest: await readFile(join(f.target, 'legacy/manifest.json')),
  }
  const boot = async () => {
    let handler
    const disposers = []
    const ctx = {
      effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
      webServer: { register(route) { handler = route.handler; return () => {} } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    await apply(ctx, { stateDir: f.target })
    const request = async (method, path, body, peer) => {
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
      const out = { status: 0, json: undefined }
      await handler({
        method, url: path, headers: { host: '127.0.0.1:1', 'x-superagent-request': '1' },
        async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
      }, {
        writeHead(status) { out.status = status },
        end(text) { const raw = String(text ?? ''); try { out.json = JSON.parse(raw) } catch { out.json = undefined } },
      }, peer)
      return out
    }
    const dispose = () => { for (const fn of disposers.reverse()) { try { fn() } catch { /* disposed */ } } }
    return { request, dispose }
  }
  const setPolicy = async policy => {
    const opened = await f.open()
    try {
      return await opened.control.accessSet(policyInput(policy, 'operator', 'integration change'))
    } finally { opened.store.close() }
  }

  // No policy preserves the Host authentication boundary and legacy live-state ownership.
  assert.equal(goalAccessStatus(f.target, { id: 'reader' }, ['engine', 'goal', 'G-000001'], undefined), 0)
  assert.equal(goalAccessStatus(f.target, { id: 'reader' }, ['engine', 'ticket', 'tkt_priv'], undefined), 0)
  assert.equal(canCancelRequiredTask(f.target, { id: 'owner' }, 'G-000001'), false)

  const first = await boot()
  let rev
  try {
    assert.equal((await first.request('GET', '/superagent/api/engine/goals', undefined, { id: 'reader' })).status, 200)
    const grant = { version: 1, goals: { 'G-000001': ['owner'] },
      requiredTaskCancellers: { 'G-000001': ['owner'] } }
    rev = await setPolicy(grant)
    assert.equal(rev.changed, true)
    assert.equal(rev.revision, 1)
    const paths = runtimePaths(f.target)
    assert.equal(existsSync(join(f.target, 'goal-access.json')), false)
    assert.equal(existsSync(join(f.target, 'legacy/state/goal-access.json')), false)
    assert.equal((await stat(paths.policy)).mode & 0o777, 0o600)
    assert.deepEqual(await readFile(join(f.target, 'legacy/state/live-state.json')), snapshotBefore.liveState)
    assert.deepEqual(await readFile(join(f.target, 'legacy/state/goals.json')), snapshotBefore.goals)
    assert.deepEqual(await readFile(join(f.target, 'legacy/manifest.json')), snapshotBefore.manifest)
    assert.equal((await readdir(f.target)).sort().includes('goal-access.json'), rootFilesBefore.includes('goal-access.json'))

    const owner = { id: 'owner' }
    const reader = { id: 'reader' }
    assert.equal(goalAccessStatus(f.target, owner, ['engine', 'goal', 'G-000001'], undefined), 0)
    assert.equal(goalAccessStatus(f.target, reader, ['engine', 'goal', 'G-000001'], undefined), 404)
    assert.equal((await first.request('GET', '/superagent/api/engine/goals', undefined, owner)).status, 200)
    assert.equal((await first.request('GET', '/superagent/api/engine/goals', undefined, reader)).status, 403)
    assert.equal((await first.request('GET', '/superagent/api/engine/tickets', undefined, owner)).status, 200)
    assert.equal((await first.request('GET', '/superagent/api/engine/tickets', undefined, reader)).status, 403)
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)).status, 200)
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, reader)).status, 404)
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_pub', undefined, reader)).status, 200)
    assert.equal((await first.request('GET', '/superagent/api/engine/tickets', undefined, undefined)).status, 403)
    assert.equal(goalAccessStatus(f.target, { id: 'reader' }, ['engine', 'operation', 'run_priv'], undefined), 404)
    assert.equal(goalAccessStatus(f.target, { id: 'owner' }, ['engine', 'operation', 'run_priv'], undefined), 0)
    assert.equal(goalAccessStatus(f.target, { id: 'owner' }, ['engine', 'ticket', 'tkt_priv'], undefined), 0)
    assert.equal(canCancelRequiredTask(f.target, { id: 'owner' }, 'G-000001'), true)
    assert.equal(canCancelRequiredTask(f.target, { id: 'reader' }, 'G-000001'), false)
    assert.equal(canCancelRequiredTask(f.target, { id: 'owner' }, 'G-000002'), false)

    // Revoke an existing peer: old links and aggregate responses are denied immediately.
    rev = await setPolicy({ version: 1, goals: { 'G-000001': [] } })
    assert.equal(rev.changed, true)
    assert.equal(rev.revision, 2)
    assert.equal(rev.policy.requiredTaskCancellers['G-000001'][0], 'owner')
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)).status, 404)
    assert.equal(goalAccessStatus(f.target, owner, ['engine', 'goal', 'G-000001'], undefined), 404)
    assert.equal((await first.request('GET', '/superagent/api/engine/tickets', undefined, owner)).status, 403)
    assert.equal((await first.request('GET', '/superagent/api/engine/goals', undefined, owner)).status, 403)
    assert.equal(canCancelRequiredTask(f.target, { id: 'owner' }, 'G-000001'), false)
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_pub', undefined, reader)).status, 200)

    // Restore unlimited and clear cancellation grants explicitly.
    rev = await setPolicy({ version: 1, goals: {}, requiredTaskCancellers: {} })
    assert.equal(rev.changed, true)
    assert.equal(rev.revision, 3)
    assert.equal(goalAccessStatus(f.target, owner, ['engine', 'goal', 'G-000001'], undefined), 0)
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)).status, 200)
    assert.equal((await first.request('GET', '/superagent/api/engine/goals', undefined, reader)).status, 200)
    assert.equal(canCancelRequiredTask(f.target, { id: 'owner' }, 'G-000001'), false)

    // Bad policies fail closed with 503; the change command refuses to overwrite a corrupt policy.
    const goodText = await readFile(paths.policy, 'utf8')
    await writeFile(paths.policy, '{"version":1,"goals":{"G-000001":"bad"}}\n', { mode: 0o600 })
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)).status, 503)
    assert.equal(goalAccessStatus(f.target, { id: 'reader' }, ['engine', 'goals'], undefined), 503)
    await writeFile(paths.policy, '{"version":1,"goals":{},"surprise":true}\n', { mode: 0o600 })
    assert.equal(goalAccessStatus(f.target, { id: 'owner' }, ['engine', 'goal', 'G-000001'], undefined), 503)
    await writeFile(paths.policy, '{', { mode: 0o600 })
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)).status, 503)
    const corruptOpen = await f.open()
    try {
      await assert.rejects(corruptOpen.control.accessSet(policyInput({ version: 1, goals: {} })),
        isCode('KERNEL_ACCESS_POLICY_CORRUPT'))
      assert.equal(await readFile(paths.policy, 'utf8'), '{')
    } finally { corruptOpen.store.close() }
    await writeFile(paths.policy, goodText, { mode: 0o600 })

    // Restrict again for restart verification.
    rev = await setPolicy({ version: 1, goals: { 'G-000001': ['owner'] },
      requiredTaskCancellers: { 'G-000001': ['owner'] } })
    assert.equal(rev.revision, 4)
  } finally { first.dispose() }

  const afterRestart = await boot()
  try {
    assert.equal((await afterRestart.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, { id: 'owner' })).status, 200)
    assert.equal((await afterRestart.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, { id: 'reader' })).status, 404)
    assert.equal((await afterRestart.request('GET', '/superagent/api/engine/goals', undefined, { id: 'reader' })).status, 403)
    assert.equal((await afterRestart.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, { id: 'reader' })).status, 404)
    assert.equal(goalAccessStatus(f.target, { id: 'owner' }, ['engine', 'goal', 'G-000001'], undefined), 0)
    assert.equal(goalAccessStatus(f.target, { id: 'reader' }, ['engine', 'goal', 'G-000001'], undefined), 404)
    assert.equal(canCancelRequiredTask(f.target, { id: 'owner' }, 'G-000001'), true)
  } finally { afterRestart.dispose() }
  const reopened = await f.open()
  try {
    const shown = await reopened.control.accessShow()
    assert.equal(shown.revision, 4)
    assert.equal(shown.audits.length, 4)
    assert.deepEqual(shown.policy, { version: 1, goals: { 'G-000001': ['owner'] },
      requiredTaskCancellers: { 'G-000001': ['owner'] } })
    assert.equal((await reopened.control.verifyMigration()).ok, true)
  } finally { reopened.store.close() }
})

test('AC-KERNEL-ACCESS-03 changelog fragment and A0/progress docs record the access entry', async () => {
  const { parseFragment } = await import('../../scripts/release-lib.mjs')
  const fragmentDir = new URL('../../changelog.d/', import.meta.url)
  const names = (await readdir(fragmentDir)).filter(name => name.endsWith('.md') && name !== 'README.md')
  let found = false
  for (const name of names) {
    const text = await readFile(new URL(name, fragmentDir), 'utf8')
    parseFragment(text, name)
    if (text.includes('access-show') && text.includes('access-set')) found = true
  }
  if (!found) {
    const changelog = await readFile(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')
    found = changelog.includes('access-show') && changelog.includes('access-set')
  }
  assert.equal(found, true, 'changelog.d fragment or CHANGELOG must describe access-show/access-set')
  const slice = await readFile(new URL('../../docs/plans/a0/storage-slice.md', import.meta.url), 'utf8')
  assert.ok(slice.includes('access-show') && slice.includes('access-set'))
  assert.ok(slice.includes('legacy/runtime/state/goal-access.json'))
  assert.ok(slice.includes('goal-access-ledger.json'))
  const progress = await readFile(new URL('../../docs/ac-orch-progress.md', import.meta.url), 'utf8')
  assert.ok(progress.includes('access-show') && progress.includes('access-set'))
  assert.equal(progress.includes('尚无专用内核授权更新入口'), false)
})
