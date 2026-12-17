import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadLiveConfig } from './config.js'
import { PROMPT_ORDERS, PROMPT_SECTION_NAMES, methodPromptSections } from './prompts.js'
import { methodBriefOf, workerBrief } from './executor.js'
import { resolveEffectiveMethod } from '../method/sa-method.v1.js'

test('S2 method 提示段：order/name/优先级与空摘要兼容', () => {
  assert.equal(PROMPT_ORDERS.brief, 100)
  assert.equal(PROMPT_ORDERS.method, 130)
  assert.equal(PROMPT_ORDERS.conventions, 140)
  assert.equal(PROMPT_ORDERS.botRole, 160)
  assert.equal(PROMPT_ORDERS.skills, 170)
  assert.equal(PROMPT_SECTION_NAMES.method, 'superagent:worker:method')
  assert.deepEqual(methodPromptSections(''), [])
  assert.deepEqual(methodPromptSections(undefined), [])
  const [section] = methodPromptSections('profile：sa-method@1（mode enforce）')
  assert.equal(section.name, 'superagent:worker:method')
  assert.equal(section.order, 130)
  assert.match(section.text, /系统硬边界 > Method Pack > 仓库 AGENTS\.md\/workerInstructions > Bot notes\/目标纠偏/)
  assert.match(section.text, /profile：sa-method@1/)
})

test('S2 methodBriefOf：显式方法配置注入 profile/SPEC/场景/分层/测试/Red/风险摘要', () => {
  const repo = {
    id: 'legacy',
    method: { paths: { architecture: 'Controller → Service → Repository' } },
    specs: { kind: 'ac-table' },
    effectiveMethod: resolveEffectiveMethod({
      repo: { paths: { architecture: 'Controller → Service → Repository' } },
    }),
  }
  const contract = {
    methodDigest: 'explicit-method-digest',
    risk: 'H',
    acs: [{ id: 'AC-ORD-001', kind: 'H' }, { id: 'AC-ORD-002', kind: 'E' }],
    specRef: { files: [{ path: 'docs/specs/use-cases/orders.md', sections: ['3. 主流程', '5. 验收'] }] },
  }
  const summary = methodBriefOf({ repo, config: { methodExplicitlyConfigured: false }, contract })
  assert.match(summary, /profile：sa-method@1/)
  assert.match(summary, /本范围 SPEC：docs\/specs\/use-cases\/orders\.md（章节：3\. 主流程、5\. 验收）/)
  assert.match(summary, /场景 ID：AC-ORD-001、AC-ORD-002（H 1 \/ E 1）/)
  assert.match(summary, /分层\/依赖规则：Controller → Service → Repository/)
  assert.match(summary, /测试约定：/)
  assert.match(summary, /风险检查：当前风险 H/)
  assert.match(summary, /Red\/Green：.*redEvidence/)
  assert.match(summary, /superagent_report_red/)
  assert.ok(summary.length <= 2001)
  const missingArch = methodBriefOf({
    repo: { method: {}, specs: { kind: 'ac-table' } },
    config: { methodExplicitlyConfigured: false },
    contract: { acs: [] },
  })
  assert.match(missingArch, /未配置架构规则，按仓库 AGENTS\.md 执行/)
  assert.match(missingArch, /场景 ID：契约未列出/)
  assert.match(missingArch, /本范围 SPEC：未冻结/)
})

test('S2 methodBriefOf：无方法配置的 legacy ac-table 仓库 brief 保持兼容（不注入 Method Pack）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-method-brief-'))
  try {
    const repoRoot = join(dir, 'repo')
    await writeFile(join(dir, 'live.json'), JSON.stringify({
      repos: [{ id: 'legacy', kind: 'oracle-ebs', repo: repoRoot, specs: { kind: 'ac-table' } }],
    }))
    const loaded = loadLiveConfig(dir)
    const repo = loaded.config.repos[0]
    const brief = workerBrief({ id: 'tkt_legacy', title: 'legacy' }, loaded.config, repo, {
      contract: { acs: [{ id: 'AC-1' }], specRef: { files: [] } },
    })
    assert.doesNotMatch(brief, /Method Pack/)
    assert.doesNotMatch(brief, /profile：sa-method@1/)
    assert.doesNotMatch(brief, /Red\/Green/)
    assert.equal(methodBriefOf({ repo, config: loaded.config, contract: { acs: [{ id: 'AC-1' }] } }), '')
    const sections = methodPromptSections(brief.includes('Method Pack') ? 'x' : '')
    assert.deepEqual(sections, [])
    // 显式配置全局 method 时才注入。
    const explicit = workerBrief({ id: 'tkt_legacy', title: 'legacy' }, { ...loaded.config, method: { profile: 'sa-method@1' }, methodExplicitlyConfigured: true }, repo)
    assert.match(explicit, /Method Pack 摘要/)
    assert.match(explicit, /profile：sa-method@1/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
