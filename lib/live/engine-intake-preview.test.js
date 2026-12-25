import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
import { ticketCode } from './notify.js'
const commandCases = ['目标：修复输入校验', '目标', '开', '停', '不对，因为范围要缩小', 'AC-ORD-001 通过 evidence', '收到', '接单 AAAA', 'ticket-stop']
async function fixture(t, mode, text) {
  const stateDir = await mkdtemp(join(tmpdir(), 'intake-preview-'))
  const config = normalizeRepos({ enabled: true, repo: join(stateDir, 'repo'), octo: { intake: mode, watchChatIds: ['fixture'], channelType: 2,
    allowSenderIds: ['human'], allowAnyHuman: true, requireMention: false, backfill: true, syncLimit: 100 },
    defaultRepo: 'fixture', repos: [{ id: 'fixture', repo: join(stateDir, 'repo'), baseBranch: 'dev',
      gitlab: { targetBranch: 'dev', baseUrl: 'https://gitlab.example', project: 'g/p' } }],
    gitlab: { targetBranch: 'dev', baseUrl: 'https://gitlab.example', project: 'g/p' },
    executor: { enabled: false }, eval: { mode: 'rules' }, notify: { enabled: true, allowSenderIds: ['human'] },
    review: { enabled: true, allowSenderIds: ['human'] } })
  const ticketId = 'tkt_preview_fixture'
  const message = { eventId: 101, eventType: 'message', messageId: 1001, messageSeq: 1, fromUid: 'human',
    channelId: 'fixture', channelType: 2, contentType: 1, text: text === 'ticket-stop' ? `停止 T-${ticketCode(ticketId)}` : text,
    at: new Date().toISOString() }
  const sends = [], acks = []
  const client = { async syncMessages() { return { messages: [message], identity: { bot_kind: 'user_bot' } } },
    async pollEvents() { return { events: [message], identity: { bot_kind: 'user_bot' } } },
    async sendText(value) { sends.push(value) }, async ack(id) { acks.push(id) } }
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config, tokens: { octo: 'fixture' } }),
    createClient: async () => client } })
  t.after(async () => { await engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { doc.channelCursors = { fixture: 0 }; doc.tickets[ticketId] = { id: ticketId, status: 'queued', links: {}, title: 'fixture' } })
  if (!['目标：修复输入校验', '目标', 'ticket-stop', '接单 AAAA', '修复：收款单银行账户必填校验'].includes(text)) {
    const draft = await engine.goals.addDraft({ objective: 'existing fixture', repo: config.defaultRepo, chatId: 'fixture' }, config)
    if (text !== '开') await engine.goals.open(draft, config)
  }
  let ticks = 0
  engine.goalTick = async () => { ticks++; return { changed: false } }
  const snapshot = async () => Object.fromEntries(await Promise.all(['live-state.json', 'goals.json', 'signal-log.json', 'inbox.json',
    'notify.json', 'operations.json', 'acceptance.json'].map(async name => [name, await readFile(join(stateDir, name), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null; throw error
    })])))
  return { engine, sends, acks, snapshot, ticks: () => ticks }
}
for (const mode of ['sync', 'events']) for (const text of commandCases) test(`${mode}: previewing ${text} cannot execute, reply or persist`, async t => {
  const f = await fixture(t, mode, text), before = await f.snapshot()
  const result = await f.engine.pollOnce({ dryRun: true })
  assert.equal(result.error, undefined)
  assert.equal(f.sends.length, 0)
  assert.equal(f.acks.length, 0)
  assert.equal(f.ticks(), 0)
  assert.deepEqual(await f.snapshot(), before)
  assert.equal(result.skipped.some(row => row.reason === 'command-preview'), true)
})
for (const mode of ['sync', 'events']) test(`${mode}: an ordinary preview can evaluate without progressing goals`, async t => {
  const f = await fixture(t, mode, '修复：收款单银行账户必填校验'), before = await f.snapshot()
  const result = await f.engine.pollOnce({ dryRun: true })
  assert.equal(result.error, undefined)
  assert.equal(result.accepted.length, 1, JSON.stringify(result))
  assert.equal(f.ticks(), 0)
  assert.equal(f.sends.length, 0)
  assert.equal(f.acks.length, 0)
  assert.deepEqual(await f.snapshot(), before)
})
for (const mode of ['sync', 'events']) test(`${mode}: the actual command is still consumed and applied once after preview`, async t => {
  const f = await fixture(t, mode, '目标：修复输入校验')
  const preview = await f.engine.pollOnce({ dryRun: true })
  assert.equal(preview.error, undefined)
  const live = await f.engine.pollOnce({ dryRun: false })
  assert.equal(live.error, undefined)
  assert.equal(f.engine.goals.drafts().length, 1)
  assert.equal(f.sends.length, 1)
  assert.equal(f.ticks(), 1)
  assert.equal(f.engine.signals.all().filter(row => row.status === 'command').length, 1)
})

for (const mode of ['sync', 'events']) test(`${mode}: a formal command creates its draft and receipt`, async t => {
  const f = await fixture(t, mode, '目标：修复输入校验')
  const result = await f.engine.pollOnce({ dryRun: false })
  assert.equal(result.error, undefined)
  assert.equal(f.engine.goals.drafts().length, 1)
  assert.equal(f.sends.length, 1)
  assert.equal(f.ticks(), 1)
  assert.equal(f.engine.signals.all().filter(row => row.status === 'command').length, 1)
})
