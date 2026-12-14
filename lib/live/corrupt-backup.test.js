import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GoalStore } from './goals.js'
import { WorkflowStore } from './workflow-store.js'
import { LiveState } from './state.js'
import { AcceptanceStore } from './acceptance.js'
import { OperationStore } from './operations.js'
import { InboxStore } from './inbox.js'
import { NotifyStore } from './outbox.js'
import { SignalStore } from './signals.js'

const stores = [
  ['goals', dir => new GoalStore({ stateDir: dir })],
  ['state', dir => new WorkflowStore({ stateDir: dir, goalId: 'G-backup' })],
  ['live-state', dir => new LiveState(dir)],
  ['acceptance', dir => new AcceptanceStore(dir)],
  ['operations', dir => new OperationStore(dir)],
  ['inbox', dir => new InboxStore(dir)],
  ['notify', dir => new NotifyStore(dir)],
  ['signal-log', dir => new SignalStore(dir)],
]

test('corrupt originals survive failed backups and existing backups are never overwritten', async t => {
  const stamp = 1797056000000
  t.mock.method(Date, 'now', () => stamp)
  for (const [name, make] of stores) for (const fault of ['directory', 'existing-file', 'none']) {
    await t.test(`${name}: ${fault}`, async t => {
      const root = await mkdtemp(join(tmpdir(), 'superagent-corrupt-backup-'))
      t.after(() => rm(root, { recursive: true, force: true }))
      const initial = make(root)
      await initial.load()
      const original = Buffer.from([0x7b, 0x62, 0x72, 0x6f, 0x6b, 0x65, 0x6e, 0xff])
      await writeFile(initial.file, original, { mode: 0o600 })
      const backup = name === 'notify' ? `${initial.file}.corrupt-${stamp}`
        : join(name === 'state' ? initial.dir : root, `${name}.corrupt-${stamp}.json`)
      if (fault === 'directory') await mkdir(backup)
      if (fault === 'existing-file') await writeFile(backup, 'earlier damaged original')
      const reopened = make(root)
      if (fault === 'none') {
        await reopened.load()
        assert.deepEqual(await readFile(backup), original)
        assert.equal((await stat(backup)).mode & 0o777, 0o600)
        if (name === 'state') assert.equal(reopened.state.status, 'blocked')
      } else {
        await assert.rejects(reopened.load(), error => ['EISDIR', 'EEXIST'].includes(error.code))
        assert.deepEqual(await readFile(initial.file), original, 'backup failure must not destroy the only original')
        if (fault === 'directory') assert.equal((await stat(backup)).isDirectory(), true)
        else assert.equal(await readFile(backup, 'utf8'), 'earlier damaged original')
      }
    })
  }
})
