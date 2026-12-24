import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoleStore, ROLE_LIMIT, builtinRoles, roleError } from './roles.js'

async function storeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'roles-'))
  const store = new RoleStore({ stateDir: dir })
  await store.load()
  return { dir, store, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const roleContent = (over = {}) => ({
  name: '前端开发岗',
  summary: '实现前端界面与交互',
  workType: 'development',
  responsibilities: '实现页面、组件和交互；补测试并处理可访问性。',
  scenarios: ['新增界面', '修复前端缺陷'],
  skills: ['React', 'CSS'],
  norms: '改动后运行客户端构建与渲染检查。',
  prompt: '按任务实现前端改动，保持既有设计系统。',
  delivery: '交付改动、测试与验证证据。',
  dataScope: '当前任务工作树与设计契约。',
  backend: 'dsh',
  ...over,
})

const actor = { kind: 'local-operator', id: 'local-operator' }

test('内置岗位不可修改且包含独立本地 UAT 岗', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const view = f.store.rolesView()
  const builtins = view.roles.filter(role => role.source === 'builtin')
  assert.equal(builtins.length, 5)
  assert.deepEqual(builtins.map(role => role.workType).sort(), ['coordination', 'development', 'development', 'investigation', 'review'])
  assert.ok(builtins.some(role => role.id === 'role-builtin-local-uat'))
  assert.ok(builtins.every(role => role.immutable && role.canInstantiate && role.currentVersion === 1))
  assert.equal(view.limits.maxCustom, ROLE_LIMIT)
  await assert.rejects(() => f.store.publishRoleVersion('role-builtin-reviewer', { content: roleContent(), expectedVersion: 1 }, { actor }),
    error => error.i18n?.code === 'roles.builtin-readonly')
  await assert.rejects(() => f.store.disableRole('role-builtin-reviewer', { confirm: true }, { actor }),
    error => error.i18n?.code === 'roles.builtin-readonly')
})

test('岗位版本不可变：发布新版本保留旧版内容，并发基于旧版保存被拒绝', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const created = await f.store.createRole({ content: roleContent() }, { actor })
  assert.equal(created.currentVersion, 1)
  const v1 = created.current.content
  const v2 = await f.store.publishRoleVersion(created.id, {
    expectedVersion: 1, note: '增加可访问性要求',
    content: roleContent({ responsibilities: '实现页面并补齐可访问性检查。', skills: ['React', 'CSS', 'a11y'] }),
  }, { actor })
  assert.equal(v2.currentVersion, 2)
  assert.equal(v2.versions.length, 2)
  assert.equal(v2.versions[0].content.responsibilities, v1.responsibilities)
  assert.equal(v2.versions[1].content.skills.includes('a11y'), true)
  await assert.rejects(() => f.store.publishRoleVersion(created.id, {
    expectedVersion: 1, content: roleContent({ name: '旧版覆盖' }),
  }, { actor }), error => error.i18n?.code === 'roles.version-conflict')
  const latest = f.store.roleDetail(created.id)
  assert.equal(latest.currentVersion, 2)
  assert.equal(latest.current.content.name, '前端开发岗')
  const same = await f.store.publishRoleVersion(created.id, { expectedVersion: 2, content: latest.current.content }, { actor })
  assert.equal(same.unchanged, true)
  assert.equal(f.store.roleDetail(created.id).versions.length, 2)
})

test('岗位草案可保存并在发布前不计入自定义启用上限；修订预览展示差异与影响实例', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const draft = await f.store.createRole({ content: roleContent({ name: '调查岗草案' }), draft: true }, { actor })
  assert.equal(draft.status, 'draft')
  assert.equal(draft.currentVersion, 0)
  assert.equal(draft.canInstantiate, false)
  assert.equal(f.store.rolesView().limits.customEnabled, 0)
  assert.equal(f.store.rolesView().limits.customDraft, 1)
  const saved = await f.store.saveRoleDraft(draft.id, { content: roleContent({ name: '调查岗草案 v2' }), baseVersion: 0 }, { actor })
  assert.equal(saved.draft.content.name, '调查岗草案 v2')
  const preview = await f.store.previewRoleVersion(draft.id, { content: roleContent({ name: '调查岗草案 v3', responsibilities: '新职责' }) })
  assert.equal(preview.valid, true)
  assert.ok(preview.diff.some(item => item.field === 'name'))
  const published = await f.store.publishRoleVersion(draft.id, { expectedVersion: 0,
    content: roleContent({ name: '调查岗正式' }) }, { actor })
  assert.equal(published.status, 'active')
  assert.equal(published.currentVersion, 1)
  assert.equal(f.store.rolesView().limits.customEnabled, 1)
  assert.equal(f.store.rolesView().limits.customDraft, 0)
})

test('内容完全相同的自定义岗位提示复用，相似岗位只在预览中建议不自动合并', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const role = await f.store.createRole({ content: roleContent() }, { actor })
  await assert.rejects(() => f.store.createRole({ content: roleContent() }, { actor }),
    error => error.i18n?.code === 'roles.duplicate-role' && error.i18n?.values?.id === role.id)
  const other = await f.store.createRole({ content: roleContent({ name: '前端开发岗二', skills: ['React', 'TypeScript'] }) }, { actor })
  const preview = await f.store.previewRoleVersion(other.id, { content: roleContent({ name: '前端开发岗三', responsibilities: '新职责' }) })
  assert.ok(preview.similarRoles.some(item => item.id === role.id))
  assert.ok(preview.similarRoles.every(item => item.id !== other.id))
})

test('自定义正式岗位上限 32：草案可保存但发布新岗位被拒，同岗位新版本不重复计数', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  for (let i = 0; i < ROLE_LIMIT; i += 1) {
    await f.store.createRole({ content: roleContent({ name: `岗位 ${i}` }) }, { actor })
  }
  assert.equal(f.store.rolesView().limits.customEnabled, ROLE_LIMIT)
  await assert.rejects(() => f.store.createRole({ content: roleContent({ name: '超限岗位' }) }, { actor }),
    error => error.i18n?.code === 'roles.limit-reached')
  const overflowDraft = await f.store.createRole({ content: roleContent({ name: '超限草案' }), draft: true }, { actor })
  assert.equal(overflowDraft.status, 'draft')
  await assert.rejects(() => f.store.publishRoleVersion(overflowDraft.id, { expectedVersion: 0, content: overflowDraft.draft.content }, { actor }),
    error => error.i18n?.code === 'roles.limit-reached')
  const first = f.store.rolesView().roles.find(role => role.source === 'user')
  const v2 = await f.store.publishRoleVersion(first.id, { expectedVersion: 1, content: roleContent({ name: '岗位新版本' }) }, { actor })
  assert.equal(v2.currentVersion, 2)
  assert.equal(f.store.rolesView().limits.customEnabled, ROLE_LIMIT)
})

test('同岗位可创建多个独立实例，固定岗位版本、冻结有效执行说明并校验作用域', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const role = await f.store.createRole({ content: roleContent() }, { actor })
  await f.store.publishRoleVersion(role.id, { expectedVersion: 1, content: roleContent({ name: '前端开发岗', responsibilities: '职责 v2' }) }, { actor })
  const a = await f.store.createInstance({ roleId: role.id, roleVersion: 1, goalId: 'G-000001', name: '成员 A',
    backend: 'claude', model: { provider: 'anthropic', model: 'claude' } }, { actor })
  const b = await f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '成员 B' }, { actor })
  assert.notEqual(a.id, b.id)
  assert.equal(a.roleVersion, 1)
  assert.equal(b.roleVersion, 2)
  assert.equal(a.effectiveBrief.responsibilities, roleContent().responsibilities)
  assert.equal(b.effectiveBrief.responsibilities, '职责 v2')
  assert.equal(a.backend, 'claude')
  assert.equal(a.effectiveBrief.permissions.note.includes('许可'), true)
  assert.equal(f.store.roleDetail(role.id).usage.instances, 2)
  assert.equal(f.store.roleDetail(role.id).usage.activeInstances, 2)
  await assert.rejects(() => f.store.createInstance({ roleId: role.id, name: '无作用域' }, { actor }),
    error => error.i18n?.code === 'roles.scope-required')
  await assert.rejects(() => f.store.createInstance({ roleId: role.id, roleVersion: 9, goalId: 'G-000001' }, { actor }),
    error => error.i18n?.code === 'roles.version-missing')
  const activated = await f.store.instanceAction(a.id, 'activate', {}, { actor })
  assert.equal(activated.status, 'idle')
  const view = f.store.instanceView(a, { ticket: () => null, runsForTicket: () => [] })
  assert.equal(view.role.currentVersion, 2)
  assert.equal(view.roleVersionSnapshot.version, 1)
  assert.equal(view.canRun, true)
})

test('停用岗位阻止新实例与新任务/Run；恢复启用后可继续；移除使实例待改派并保留历史', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const role = await f.store.createRole({ content: roleContent() }, { actor })
  const instance = await f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '成员 A' }, { actor })
  await assert.rejects(() => f.store.disableRole(role.id, {}, { actor }),
    error => error.i18n?.code === 'roles.confirm-required')
  const impact = f.store.roleImpact(role.id, 'disable')
  assert.equal(impact.counts.activeInstances, 1)
  assert.ok(impact.alternatives.some(item => item.source === 'builtin'))
  const disabled = await f.store.disableRole(role.id, { confirm: true }, { actor })
  assert.equal(disabled.status, 'disabled')
  await assert.rejects(() => f.store.createInstance({ roleId: role.id, goalId: 'G-000001' }, { actor }),
    error => error.i18n?.code === 'roles.role-disabled')
  await assert.rejects(() => f.store.instanceAction(instance.id, 'task.add', { title: '新任务' }, { actor }),
    error => error.i18n?.code === 'roles.role-disabled')
  const blockedView = f.store.instanceView(instance)
  assert.equal(blockedView.canRun, false)
  assert.match(blockedView.blockReason, /岗位已停用/)
  await f.store.enableRole(role.id, { actor })
  await f.store.instanceAction(instance.id, 'task.add', { title: '新任务' }, { actor })
  const removed = await f.store.removeRole(role.id, { confirm: true }, { actor })
  assert.equal(removed.role.status, 'removed')
  assert.equal(removed.impact.counts.activeInstances, 1)
  const view = f.store.instanceDetail(instance.id)
  assert.equal(view.status, 'needs-reassignment')
  assert.equal(f.store.rolesView().roles.find(item => item.id === role.id).status, 'removed')
})

test('实例任务与状态联动，替换实例创建继任者并携带交接卡与任务身份', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const role = await f.store.createRole({ content: roleContent() }, { actor })
  const old = await f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '成员 A' }, { actor })
  const added = await f.store.instanceAction(old.id, 'task.add', { title: '修复登录页', ticketId: 'tkt_1' }, { actor })
  assert.equal(added.status, 'planned')
  const task = added.tasks[0]
  await f.store.instanceAction(old.id, 'task.update', { taskId: task.id, status: 'waiting', waitingReason: '等待接口' }, { actor })
  assert.equal(f.store.instanceDetail(old.id).status, 'waiting')
  await f.store.instanceAction(old.id, 'task.update', { taskId: task.id, status: 'active' }, { actor })
  assert.equal(f.store.instanceDetail(old.id).status, 'running')
  await assert.rejects(() => f.store.instanceAction(old.id, 'replace', { reason: '换人' }, { actor }),
    error => error.i18n?.code === 'roles.instance-busy')
  await f.store.instanceAction(old.id, 'task.update', { taskId: task.id, status: 'succeeded', evidenceRefs: ['gates.log'] }, { actor })
  assert.equal(f.store.instanceDetail(old.id).status, 'idle')
  const v2 = await f.store.publishRoleVersion(role.id, { expectedVersion: 1, content: roleContent({ responsibilities: '职责 v2' }) }, { actor })
  assert.equal(v2.currentVersion, 2)
  const replaced = await f.store.instanceAction(old.id, 'replace', { roleVersion: 2, reason: '职责升级' }, { actor })
  assert.equal(replaced.previous.status, 'exited')
  assert.equal(replaced.previous.replacedBy, replaced.instance.id)
  assert.equal(replaced.instance.handoffFrom, old.id)
  assert.equal(replaced.instance.roleVersion, 2)
  assert.equal(replaced.instance.status, 'planned')
  assert.equal(replaced.handoff.tasks.length, 0)
  assert.equal(replaced.handoff.evidenceRefs.includes('gates.log'), true)
  assert.ok(f.store.instanceDetail(replaced.instance.id).handoff)
})

test('替换连带交接未收尾任务：同一任务身份进入继任实例，旧实例保留可查历史', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const role = await f.store.createRole({ content: roleContent() }, { actor })
  const old = await f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '成员 A' }, { actor })
  const task = (await f.store.instanceAction(old.id, 'task.add', { title: '等待接口', status: 'ready', ticketId: 'tkt_2' }, { actor })).tasks[0]
  const replaced = await f.store.instanceAction(old.id, 'replace', { reason: '换人接手' }, { actor })
  assert.equal(replaced.previous.tasks[0].handedOffTo, replaced.instance.id)
  assert.equal(replaced.instance.tasks.length, 1)
  assert.equal(replaced.instance.tasks[0].id, task.id)
  assert.equal(replaced.instance.tasks[0].previousInstanceId, old.id)
  assert.equal(replaced.instance.tasks[0].handedOffTo, undefined)
  assert.equal(replaced.handoff.tasks[0].id, task.id)
  assert.equal(replaced.handoff.unresolved[0].title, '等待接口')
  assert.equal(replaced.instance.handoff.from, old.id)
})

test('旧 Bot 映射为 legacy-bot 历史岗位快照，不补造实例；重复导入幂等', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const bots = [{ id: 'frontend-bot', name: '前端 Bot', description: '改前端', whenToUse: '前端任务',
    backend: 'dsh', prompt: { role: '你负责前端' }, deliverable: 'change', skills: { prefer: ['React'] } }]
  const first = await f.store.importLegacyBots(bots, { actor })
  assert.equal(first.imported, 1)
  const role = f.store.rolesView().roles.find(item => item.legacyBotId === 'frontend-bot')
  assert.equal(role.source, 'legacy-bot')
  assert.equal(role.current.content.prompt, '你负责前端')
  assert.equal(role.usage.instances, 0)
  const second = await f.store.importLegacyBots(bots, { actor })
  assert.equal(second.skipped, 1)
  assert.equal(f.store.rolesView().limits.customEnabled, 1)
})

test('岗位与实例持久化可重载，受损文件拒绝覆盖', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const role = await f.store.createRole({ content: roleContent() }, { actor })
  const instance = await f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '成员 A' }, { actor })
  await f.store.instanceAction(instance.id, 'task.add', { title: '任务一' }, { actor })
  const reloaded = new RoleStore({ stateDir: f.dir })
  await reloaded.load()
  assert.equal(reloaded.roleDetail(role.id).currentVersion, 1)
  assert.equal(reloaded.instanceDetail(instance.id).tasks[0].title, '任务一')
  assert.equal(reloaded.roleDetail('role-builtin-reviewer').immutable, true)
  await writeFile(join(f.dir, 'roles.json'), '{bad json')
  const broken = new RoleStore({ stateDir: f.dir })
  await broken.load()
  assert.match(broken.rolesView().readProblem ?? '', /不可读/)
  await assert.rejects(() => broken.createRole({ content: roleContent() }, { actor }),
    error => error.i18n?.code === 'roles.store-corrupt')
  assert.equal(await readFile(join(f.dir, 'roles.json'), 'utf8'), '{bad json')
})

test('Engine 集成：实例归属目标、任务关联工单作用域与只读 Run 富化', async t => {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'roles-engine-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  await import('node:fs/promises').then(fs => fs.mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true }))
  await writeFile(join(repo, 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo }] }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const opened = await engine.openGoal({ objective: '目标一', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const role = await engine.createRole({ content: roleContent({ name: '集成岗位' }) })
  await assert.rejects(() => engine.createInstance({ roleId: role.id, goalId: 'G-999999' }),
    error => error.i18n?.code === 'roles.goal-unknown')
  const instance = await engine.createInstance({ roleId: role.id, goalId, name: '成员 A' })
  assert.equal(instance.scope.goalId, goalId)
  const doc = engine.state.state
  doc.tickets = { ...(doc.tickets ?? {}) }
  doc.tickets.tkt_same = { id: 'tkt_same', goalId, status: 'working', title: '同目标工单' }
  doc.tickets.tkt_other = { id: 'tkt_other', goalId: 'G-999999', status: 'working', title: '别的目标' }
  doc.runs = [{ id: 'run_same', ticketId: 'tkt_same', status: 'succeeded', backend: 'dsh', startedAt: new Date().toISOString() }]
  await assert.rejects(() => engine.instanceAction(instance.id, 'task.add', { title: '越界', ticketId: 'tkt_other' }),
    error => error.i18n?.code === 'roles.ticket-scope-mismatch')
  await assert.rejects(() => engine.instanceAction(instance.id, 'task.add', { title: '未知', ticketId: 'tkt_missing' }),
    error => error.i18n?.code === 'roles.ticket-unknown')
  const updated = await engine.instanceAction(instance.id, 'task.add', { title: '复核', ticketId: 'tkt_same' })
  assert.equal(updated.tasks[0].ticket.status, 'working')
  assert.equal(updated.tasks[0].runs[0].id, 'run_same')
  const list = engine.instancesView({ goalId })
  assert.equal(list.instances.length, 1)
  assert.ok(list.goals.some(goal => goal.id === goalId))
  const roles = engine.rolesView()
  assert.ok(roles.roles.some(item => item.id === role.id && item.usage.instances === 1))
  assert.ok(Array.isArray(roles.legacyBots))
})

test('移除岗位后的待改派实例可替换到其他启用岗位并生成交接', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const oldRole = await f.store.createRole({ content: roleContent({ name: '旧岗位' }) }, { actor })
  const newRole = await f.store.createRole({ content: roleContent({ name: '新岗位', responsibilities: '接手职责' }) }, { actor })
  const old = await f.store.createInstance({ roleId: oldRole.id, goalId: 'G-000001', name: '旧成员' }, { actor })
  await f.store.instanceAction(old.id, 'task.add', { title: '待接手任务', ticketId: 'tkt_9' }, { actor })
  await f.store.removeRole(oldRole.id, { confirm: true }, { actor })
  assert.equal(f.store.instanceDetail(old.id).status, 'needs-reassignment')
  const replaced = await f.store.instanceAction(old.id, 'replace', { roleId: newRole.id, reason: '岗位移除，改派新岗位' }, { actor })
  assert.equal(replaced.instance.roleId, newRole.id)
  assert.equal(replaced.instance.roleVersion, 1)
  assert.equal(replaced.instance.tasks[0].title, '待接手任务')
  assert.equal(replaced.instance.tasks[0].ticketId, 'tkt_9')
  assert.equal(replaced.handoff.toRoleId, newRole.id)
  assert.equal(replaced.handoff.toRoleVersion, 1)
  assert.equal(f.store.instanceDetail(old.id).status, 'exited')
  assert.equal(f.store.instanceDetail(old.id).replacedBy, replaced.instance.id)
})

test('AC-ROLE-LIFECYCLE-01 岗位草案记录来源与消耗；同内容复用不新增岗位与额度，旧 Bot 不参与复用', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const provenance = {
    source: 'coordination', collaborationId: 'C-000001', coordinatorInstanceId: 'A-000001',
    coordinatorRunId: 'run_1', reason: '缺少结论文档岗',
    usage: { status: 'reported', input_tokens: 12, output_tokens: 8, total_tokens: 20 },
  }
  const draft = await f.store.createRole({
    content: roleContent({ name: '协调草案岗' }), source: 'coordination', draft: true,
    provenance, billing: { status: 'pending', usage: provenance.usage },
  }, { actor })
  assert.equal(draft.status, 'draft')
  assert.equal(draft.canInstantiate, false)
  assert.equal(draft.provenance.source, 'coordination')
  assert.equal(draft.provenance.collaborationId, 'C-000001')
  assert.equal(draft.provenance.coordinatorRunId, 'run_1')
  assert.equal(draft.provenance.usage.total_tokens, 20)
  assert.equal(draft.billing.status, 'pending')
  await assert.rejects(() => f.store.createInstance({ roleId: draft.id, goalId: 'G-000001', name: '草案实例' }, { actor }),
    error => error.i18n?.code === 'roles.role-not-active')
  const saved = await f.store.saveRoleDraft(draft.id, {
    content: roleContent({ name: '协调草案岗', summary: '更新后的草案说明' }),
  }, { actor })
  assert.equal(saved.provenance.coordinatorRunId, 'run_1')
  assert.equal(saved.billing.status, 'pending')
  const before = f.store.rolesView().limits
  const reused = await f.store.createRole({
    content: roleContent({ name: '协调草案岗', summary: '更新后的草案说明' }), source: 'coordination',
    draft: true, reuseExisting: true,
  }, { actor })
  assert.equal(reused.id, draft.id)
  assert.equal(reused.reused, true)
  const after = f.store.rolesView().limits
  assert.equal(after.totalCustom, before.totalCustom)
  assert.equal(after.customDraft, before.customDraft)
  await assert.rejects(() => f.store.createRole({
    content: roleContent({ name: '协调草案岗', summary: '更新后的草案说明' }),
  }, { actor }), error => error.i18n?.code === 'roles.duplicate-role')

  const unknownDraft = await f.store.createRole({
    content: roleContent({ name: '未知消耗草案', responsibilities: '另一职责' }), source: 'coordination', draft: true,
    provenance: { source: 'coordination', collaborationId: 'C-000001', usage: null },
  }, { actor })
  assert.equal(unknownDraft.provenance.usage.status, 'unknown')
  assert.equal(unknownDraft.billing.status, 'pending')
  assert.equal(unknownDraft.billing.usage.status, 'unknown')

  const confirmed = await f.store.confirmRoleBilling(draft.id, { collaborationId: 'C-000001', planId: 'P-000001' }, { actor })
  assert.equal(confirmed.billing.status, 'confirmed')
  assert.equal(confirmed.billing.planId, 'P-000001')
  assert.ok(confirmed.billing.confirmedAt)
  const again = await f.store.confirmRoleBilling(draft.id, { collaborationId: 'C-000001', planId: 'P-000001' }, { actor })
  assert.equal(again.billing.confirmedAt, confirmed.billing.confirmedAt)
  const published = await f.store.publishRoleVersion(draft.id, { expectedVersion: 0, content: saved.draft.content }, { actor })
  assert.equal(published.status, 'active')
  assert.equal(published.currentVersion, 1)
  assert.equal(published.provenance.coordinatorRunId, 'run_1')
  assert.equal(published.billing.status, 'confirmed')

  const bots = [{ id: 'legacy-x', name: '旧岗位 Bot', description: '旧岗', whenToUse: '旧任务', backend: 'dsh',
    prompt: { role: '旧提示' }, deliverable: 'change' }]
  await f.store.importLegacyBots(bots, { actor })
  const legacy = f.store.rolesView().roles.find(role => role.legacyBotId === 'legacy-x')
  const fresh = await f.store.createRole({ content: legacy.current.content, source: 'user', reuseExisting: true }, { actor })
  assert.notEqual(fresh.id, legacy.id)
  assert.equal(fresh.reused, undefined)
})

test('AC-ROLE-LIFECYCLE-02 影响预览列出逐条在飞/等待任务与替代岗位；版本冻结与并发确认、历史回查', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const role = await f.store.createRole({ content: roleContent({ name: '在用岗位' }) }, { actor })
  const alt = await f.store.createRole({ content: roleContent({ name: '替代岗位', responsibilities: '替代职责' }) }, { actor })
  const inst = await f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '成员 A' }, { actor })
  const activeTask = (await f.store.instanceAction(inst.id, 'task.add', { title: '在飞任务', status: 'active' }, { actor })).tasks[0]
  const waitingTask = (await f.store.instanceAction(inst.id, 'task.add', {
    title: '等待任务', status: 'waiting', waitingReason: '等待接口',
  }, { actor })).tasks[1]
  const impact = f.store.roleImpact(role.id, 'remove')
  assert.equal(impact.roleVersion, 1)
  assert.equal(impact.tasks.length, 2)
  const inflight = impact.tasks.find(task => task.id === activeTask.id)
  assert.equal(inflight.status, 'active')
  assert.equal(inflight.instanceId, inst.id)
  assert.equal(inflight.instanceName, '成员 A')
  const waiting = impact.tasks.find(task => task.id === waitingTask.id)
  assert.equal(waiting.waitingReason, '等待接口')
  assert.equal(impact.alternatives.some(item => item.id === alt.id), true)
  assert.equal(impact.counts.inFlightTasks, 1)
  assert.equal(impact.counts.waitingTasks, 1)
  assert.equal(impact.counts.activeInstances, 1)

  const preview = await f.store.previewRoleVersion(role.id, {
    baseVersion: 1, content: roleContent({ name: '在用岗位', responsibilities: '新职责' }),
  })
  assert.equal(preview.impact.tasks.length, 2)
  assert.equal(preview.freeze.autoUpgrade, false)
  assert.equal(preview.freeze.currentVersion, 1)
  assert.equal(preview.freeze.nextVersion, 2)
  assert.equal(preview.freeze.instances.length, 1)
  assert.equal(preview.freeze.instances[0].id, inst.id)
  assert.equal(preview.freeze.instances[0].roleVersion, 1)
  const briefBefore = JSON.stringify(f.store.instanceDetail(inst.id).effectiveBrief)
  await f.store.publishRoleVersion(role.id, {
    expectedVersion: 1, content: roleContent({ name: '在用岗位', responsibilities: '新职责' }),
  }, { actor })
  const frozen = f.store.instanceDetail(inst.id)
  assert.equal(frozen.roleVersion, 1)
  assert.equal(JSON.stringify(frozen.effectiveBrief), briefBefore)
  assert.equal(f.store.roleDetail(role.id).versions.length, 2)

  await assert.rejects(() => f.store.disableRole(role.id, { confirm: true, expectedVersion: 1 }, { actor }),
    error => error.i18n?.code === 'roles.version-conflict')
  const disabled = await f.store.disableRole(role.id, { confirm: true, expectedVersion: 2 }, { actor })
  assert.equal(disabled.status, 'disabled')
  assert.equal(f.store.roleDetail(role.id).versions.length, 2)
  await assert.rejects(() => f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '停用后新实例' }, { actor }),
    error => error.i18n?.code === 'roles.role-disabled')
  await assert.rejects(() => f.store.instanceAction(inst.id, 'task.add', { title: '停用后新任务' }, { actor }),
    error => error.i18n?.code === 'roles.role-disabled')
  await assert.rejects(() => f.store.instanceAction(inst.id, 'run.record', { run: { id: 'run_x', status: 'running' } }, { actor }),
    error => error.i18n?.code === 'roles.role-disabled')
  await f.store.enableRole(role.id, { actor })
  await assert.rejects(() => f.store.removeRole(role.id, { confirm: true, expectedVersion: 1 }, { actor }),
    error => error.i18n?.code === 'roles.version-conflict')
  const removed = await f.store.removeRole(role.id, { confirm: true, expectedVersion: 2 }, { actor })
  assert.equal(removed.role.status, 'removed')
  assert.equal(removed.role.versions.length, 2)
  assert.equal(removed.role.versions[0].content.responsibilities.includes('实现页面'), true)
  assert.equal(removed.impact.tasks.length, 2)
  const history = f.store.roleDetail(role.id)
  assert.equal(history.status, 'removed')
  assert.equal(history.versions.length, 2)
  assert.equal(history.versions[1].content.responsibilities, '新职责')
  const reassigned = f.store.instanceDetail(inst.id)
  assert.equal(reassigned.status, 'needs-reassignment')
  assert.equal(reassigned.tasks.length, 2)
  assert.equal(reassigned.roleVersion, 1)
  await assert.rejects(() => f.store.createInstance({ roleId: role.id, goalId: 'G-000001', name: '移除后新实例' }, { actor }),
    error => error.i18n?.code === 'roles.role-removed')
  await assert.rejects(() => f.store.instanceAction(inst.id, 'task.add', { title: '移除后新任务' }, { actor }),
    error => error.i18n?.code === 'roles.instance-revoked' || error.i18n?.code === 'roles.role-removed')
  await assert.rejects(() => f.store.instanceAction(inst.id, 'run.record', { run: { id: 'run_y', status: 'running' } }, { actor }),
    error => error.i18n?.code === 'roles.instance-revoked' || error.i18n?.code === 'roles.role-removed')

  const oldRole = await f.store.createRole({ content: roleContent({ name: '显式迁移旧岗', responsibilities: '旧职责' }) }, { actor })
  const old = await f.store.createInstance({ roleId: oldRole.id, goalId: 'G-000001', name: '旧成员' }, { actor })
  await f.store.instanceAction(old.id, 'task.add', { title: '待接手', status: 'ready' }, { actor })
  const oldBrief = JSON.stringify(f.store.instanceDetail(old.id).effectiveBrief)
  await f.store.removeRole(oldRole.id, { confirm: true, expectedVersion: 1 }, { actor })
  const migrated = await f.store.instanceAction(old.id, 'replace', { roleId: alt.id, reason: '显式迁移' }, { actor })
  assert.equal(migrated.instance.roleId, alt.id)
  assert.equal(migrated.instance.roleVersion, 1)
  assert.equal(migrated.handoff.toRoleId, alt.id)
  assert.equal(JSON.stringify(migrated.previous.effectiveBrief), oldBrief)
  assert.equal(f.store.roleDetail(oldRole.id).currentVersion, 1)
})

test('coordinator exit recognizes a verified legacy finish but rejects active and malformed runs',async t=>{
  const f=await storeFixture()
  t.after(f.cleanup)
  const instance=await f.store.createInstance({roleId:'role-builtin-coordinator',goalId:'G-test'})
  await f.store.instanceAction(instance.id,'activate')
  const run={id:'run-1',kind:'coordinator',startedAt:'2026-01-01T01:00:00Z',finishedAt:'2026-01-01T01:00:01Z',status:'succeeded'}
  for(const invalid of [{status:'running'},{finishedAt:'invalid'},{kind:'worker'},{finishedAt:run.startedAt.replace('2026','2025')}]){
    await f.store.instanceAction(instance.id,'run.record',{run:{...run,...invalid}})
    await assert.rejects(()=>f.store.instanceAction(instance.id,'exit'),/未收尾/)
  }
  await f.store.instanceAction(instance.id,'run.record',{run})
  await f.store.instanceAction(instance.id,'exit')
  assert.equal(f.store.instanceDetail(instance.id).status,'exited')
})
