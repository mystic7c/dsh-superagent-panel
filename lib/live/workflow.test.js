import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actionKeyOf, compilePlan, executorTypeOf, nextActionOf, templateDigest, templateOf, WORKFLOW_TEMPLATE_IDS } from './workflow.js'

const nodesOf = (id, version) => templateOf(id, version).nodes.map(node => ({ ...node, status: 'pending' }))
const withStatus = (nodes, id, patch) => nodes.map(node => node.id === id ? { ...node, ...patch } : node)

test('当前语义图摘要稳定，历史模板版本拒绝加载', () => {
  assert.deepEqual(WORKFLOW_TEMPLATE_IDS, ['validation-only', 'change', 'investigate-change', 'converge', 'acceptance-only'])
  for (const [id,v] of [['change',2],['change',3],['converge',2],['investigate-change',2]]) assert.throws(()=>templateOf(id,v), /没有版本/)
  const first = templateOf('change')
  assert.equal(first.version, 1)
  assert.equal(first.reportSchema, 'method@1')
  assert.equal(first.digest, templateDigest('change'))
  assert.deepEqual(first.nodes.map(node => node.id),
    ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs', 'deliver', 'pr-ready'])
  assert.deepEqual(first.nodes.find(node => node.id === 'implement').dependsOn, ['design-solution'])
  assert.equal(first.nodes.find(node => node.id === 'implement').reportSchema, 'method@1')
  const localUat = templateOf('change', { localUat: true })
  assert.deepEqual(localUat.nodes.slice(5, 9).map(node => node.id),
    ['review', 'start-local-uat', 'local-uat', 'validate-acs'])
  assert.deepEqual(localUat.nodes.find(node => node.id === 'validate-acs').dependsOn, ['local-uat'])
  assert.equal(localUat.nodes.find(node => node.id === 'local-uat').independent, true)
  assert.deepEqual(localUat.nodes.at(-1).dependsOn, ['pr-ready'])
  assert.equal(localUat.nodes.at(-1).id, 'await-deploy')
  assert.notEqual(localUat.digest, first.digest)
  assert.equal(templateOf('change', 1).digest, first.digest)
  // T07：调查型路径在需求草案与契约确认之间插入一个调查节点；确认改成等它完成，实施仍然在确认之后。
  const investigate = templateOf('investigate-change')
  assert.equal(investigate.version, 1)
  assert.equal(investigate.reportSchema, 'method@1')
  assert.deepEqual(investigate.nodes.map(node => node.id),
    ['draft-requirements', 'investigate', 'confirm-contract', 'implement', 'gates', 'review', 'validate-acs', 'deliver', 'pr-ready'])
  assert.deepEqual(investigate.nodes.find(node => node.id === 'confirm-contract').dependsOn, ['investigate'])
  assert.equal(investigate.digest, templateDigest('investigate-change'))
  // T07 converge@2：测试/归并发现/修复/交付/等部署/定向复验/部署后全范围验证/终检，全部单线依赖。
  const converge = templateOf('converge')
  assert.equal(converge.version, 1)
  assert.equal(converge.reportSchema, 'method@1')
  assert.equal(converge.nodes.find(node => node.id === 'review').reportSchema, 'method@1')
  assert.deepEqual(converge.nodes.map(node => node.id),
    ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver', 'await-deploy', 're-verify', 'full-verify', 'final-check'])
  assert.deepEqual(converge.nodes.find(node => node.id === 'merge-findings').dependsOn, ['test'])
  assert.deepEqual(converge.nodes.find(node => node.id === 'final-check').dependsOn, ['full-verify'])
  assert.equal(converge.digest, templateDigest('converge'))
  assert.equal(templateOf('validation-only').version, 1)
  assert.equal(templateOf('validation-only').reportSchema, 'method@1')
  const acceptance = templateOf('acceptance-only')
  assert.deepEqual(acceptance.nodes.map(node => node.id),
    ['confirm-contract', 'plan-freeze', 'verify-readonly', 'review-evidence', 'validate-acs'])
  assert.equal(acceptance.nodes.some(node => ['implement', 'gates', 'deliver', 'pr-ready', 'await-deploy'].includes(node.id)), false)
  const instantiated = templateOf('change').nodes
  assert.equal(instantiated.find(node => node.id === 'implement').reportSchema, 'method@1')
  assert.throws(() => templateOf('mars'), /未知工作流模板/)
  assert.throws(() => templateDigest('mars'), /未知工作流模板/)
  // 返回的是拷贝：调用方改不动模板本身（否则同版本就有了两种含义）。
  first.nodes[0].kind = 'human'
  assert.equal(templateOf('change').nodes[0].kind, 'bot')
})

test('稳定动作键覆盖全部绑定字段，任一变化就是另一个动作', () => {
  const base = { goalId: 'G-1', contractRevision: 3, nodeId: 'gates', iteration: 0, attempt: 1, actionKind: 'run-program-node',
    inputDigest: 'd1' }
  const key = actionKeyOf(base)
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(actionKeyOf({ ...base }), key)
  for (const changed of [{ contractRevision: 4 }, { nodeId: 'review' }, { iteration: 1 }, { attempt: 2 },
    { actionKind: 'dispatch-node' }, { inputDigest: 'd2' }]) {
    assert.notEqual(actionKeyOf({ ...base, ...changed }), key, JSON.stringify(changed))
  }
  assert.throws(() => actionKeyOf({ ...base, goalId: '' }), /需要 goalId/)
})

test('预览冻结来源任务与目标意图，纯验收图不含交付动作', () => {
  const repo = { id: 'first', baseBranch: 'release/next', workflow: { enabled: true, template: 'change' } }
  const draft = { objective: '核对对象', mode: 'loop', acceptanceOnly: true,
    sourceTask: { origin: 'tracker', id: 'ticket-1', version: '1' } }
  const plan = compilePlan({ repo, draft, candidate: 'candidate-1' })
  assert.equal(plan.template, 'acceptance-only')
  assert.equal(plan.nodes.some(node => ['implement', 'deliver', 'pr-ready', 'await-deploy'].includes(node.taskRole)), false)
  assert.equal(compilePlan({ repo: { ...repo, id: 'second' }, draft, candidate: 'candidate-1' }).digest, plan.digest)
  assert.notEqual(compilePlan({ repo, draft: { ...draft, sourceTask: { ...draft.sourceTask, version: '2' } },
    candidate: 'candidate-1' }).digest, plan.digest)
  assert.notEqual(compilePlan({ repo, draft: { ...draft, mode: 'delivery' }, candidate: 'candidate-1' }).digest, plan.digest)
})

test('validation-only@1：先等人确认版本，再跑程序验证，最后等人验收（AC-SDLC-008/009）', () => {
  const nodes = nodesOf('validation-only')
  const first = nextActionOf({ goalId: 'G-1', contractRevision: 1, nodes })
  assert.equal(first.action, 'wait')
  assert.equal(first.nodeId, 'confirm-target')
  assert.match(first.reason, /需要人处理/)
  const confirmed = withStatus(nodes, 'confirm-target', { status: 'succeeded' })
  const second = nextActionOf({ goalId: 'G-1', contractRevision: 1, nodes: confirmed })
  assert.equal(second.action, 'dispatch')
  assert.equal(second.nodeId, 'verify-acs')
  assert.equal(second.actionKind, 'run-program-node')
  assert.equal(second.key, actionKeyOf({ goalId: 'G-1', contractRevision: 1, nodeId: 'verify-acs', iteration: 0,
    attempt: 1, actionKind: 'run-program-node', inputDigest: '' }))
  const verified = withStatus(confirmed, 'verify-acs', { status: 'succeeded' })
  const third = nextActionOf({ goalId: 'G-1', contractRevision: 1, nodes: verified })
  assert.equal(third.action, 'wait')
  assert.equal(third.nodeId, 'accept')
})

test('change：依赖没成功前不派后继，按图顺序派第一个可跑的节点', () => {
  const nodes = nodesOf('change')
  const first = nextActionOf({ goalId: 'G-1', contractRevision: 1, nodes })
  assert.equal(first.nodeId, 'draft-requirements')
  assert.equal(first.actionKind, 'dispatch-node')
  const drafted = withStatus(nodes, 'draft-requirements', { status: 'succeeded' })
  const second = nextActionOf({ goalId: 'G-1', contractRevision: 1, nodes: drafted })
  assert.equal(second.action, 'wait')
  assert.equal(second.nodeId, 'confirm-contract')
  const confirmed = withStatus(drafted, 'confirm-contract', { status: 'succeeded' })
  const third = nextActionOf({ goalId: 'G-1', contractRevision: 1, nodes: confirmed })
  assert.equal(third.nodeId, 'design-solution')
  assert.equal(third.action, 'dispatch')
})

test('运行中的节点先等它结束，失败默认停车、显式 retry 才重开', () => {
  const nodes = withStatus(nodesOf('change'), 'draft-requirements', { status: 'running' })
  const running = nextActionOf({ goalId: 'G-1', nodes })
  assert.equal(running.action, 'wait')
  assert.equal(running.status, 'running')
  const failed = withStatus(nodesOf('change'), 'draft-requirements', { status: 'failed', attempt: 1 })
  const stopped = nextActionOf({ goalId: 'G-1', nodes: failed })
  assert.equal(stopped.action, 'stop')
  assert.match(stopped.reason, /需要人工决定/)
  const retry = nextActionOf({ goalId: 'G-1', nodes: withStatus(failed, 'draft-requirements', { retry: true }) })
  assert.equal(retry.action, 'dispatch')
  assert.equal(retry.attempt, 2)
  assert.notEqual(retry.key, nextActionOf({ goalId: 'G-1', nodes }).key)
})

test('输入变了：成功节点的旧通过失效，按新输入开新尝试（AC-SDLC-005/027）', () => {
  const nodes = nodesOf('validation-only').map(node => ({ ...node, inputDigest: 'spec-A' }))
  const succeeded = withStatus(nodes, 'confirm-target', { status: 'succeeded', attempt: 1 })
  const stable = nextActionOf({ goalId: 'G-1', nodes: succeeded, inputDigest: 'spec-A' })
  assert.equal(stable.nodeId, 'verify-acs')
  const changed = nextActionOf({ goalId: 'G-1', nodes: succeeded, inputDigest: 'spec-B' })
  // 人工节点重开不是派单：没人可派，必须等重新确认（T04 纯函数缺陷之三）。
  assert.equal(changed.action, 'wait')
  assert.equal(changed.nodeId, 'confirm-target')
  assert.equal(changed.status, 'waiting-human')
  assert.match(changed.reason, /输入已变/)
  // 机器节点重开才是派单。
  const botNodes = nodesOf('change').map(node => node.id === 'draft-requirements'
    ? { ...node, status: 'succeeded', attempt: 1, inputDigest: 'spec-A' } : node)
  const botChanged = nextActionOf({ goalId: 'G-1', nodes: botNodes, inputDigest: 'spec-B' })
  assert.equal(botChanged.action, 'dispatch')
  assert.equal(botChanged.nodeId, 'draft-requirements')
  assert.equal(botChanged.attempt, 2)
})

test('缺节点表、依赖缺失或依赖未完成都不猜下一步', () => {
  assert.equal(nextActionOf({}).action, 'stop')
  const dangling = [{ id: 'a', kind: 'bot', status: 'pending', dependsOn: ['missing'] }]
  assert.match(nextActionOf({ nodes: dangling }).reason, /不在节点表里/)
  const waiting = nodesOf('change')
  const notReady = nextActionOf({ goalId: 'G-1', nodes: withStatus(waiting, 'draft-requirements', { status: 'blocked',
    retry: true }) })
  assert.equal(notReady.action, 'wait')
  assert.equal(executorTypeOf({ id: 'x', kind: 'program' }), 'program')
  assert.throws(() => executorTypeOf({ id: 'x', kind: 'robot' }), /执行者未知/)
})

test('P1：等待人工/外部结果的节点不等于完成，依赖成环要停车', () => {
  const nodes = nodesOf('change').map(node => ({ ...node, status: 'pending' }))
  const human = nodes.find(node => node.id === 'confirm-contract')
  human.status = 'waiting-human'
  const action = nextActionOf({ goalId: 'G-1', nodes })
  assert.equal(action.action, 'wait', 'a waiting node is still waiting, not done')
  assert.equal(action.nodeId, 'confirm-contract')
  const external = nodesOf('change').map(node => ({ ...node, status: 'pending' }))
  external.find(node => node.id === 'draft-requirements').status = 'waiting-external'
  const waiting = nextActionOf({ goalId: 'G-1', nodes: external })
  assert.equal(waiting.action, 'wait')
  assert.match(waiting.reason, /外部/)
  // 依赖成环：不能再报完成/永远等待，要停车。
  const cyclic = [{ id: 'a', kind: 'bot', status: 'pending', dependsOn: ['b'] },
    { id: 'b', kind: 'bot', status: 'pending', dependsOn: ['a'] }]
  const stopped = nextActionOf({ goalId: 'G-1', nodes: cyclic })
  assert.equal(stopped.action, 'stop')
  assert.match(stopped.reason, /成环/)
})

test('P1：调用者拿到的节点表不会污染全局模板', () => {
  const first = templateOf('validation-only')
  first.nodes[0].dependsOn.push('someone-else')
  first.nodes[1].id = 'renamed'
  const second = templateOf('validation-only')
  assert.deepEqual(second.nodes[0].dependsOn, [])
  assert.equal(second.nodes[1].id, 'verify-acs')
})
