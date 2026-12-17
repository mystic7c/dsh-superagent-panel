import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  validateMethodConfig,
  validateMethodOverride,
  resolveEffectiveMethod,
  checkSpec,
  checkTrace,
  checkArchitecture,
  checkDocs,
} from '../method/index.js'
import { parseSpecDoc } from './specs.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SCENARIO_IDS = [
  'UI-IMPACT-H01',
  'UI-IMPACT-H02',
  'UI-IMPACT-H03',
  'UI-IMPACT-E01',
  'UI-IMPACT-E02',
  'UI-IMPACT-INV-001',
]

async function readRoot(rel) {
  return readFile(resolve(root, rel), 'utf8')
}

test('sa-method.json validates as a Method Pack config and stays a full config, not a repo override', async () => {
  const config = JSON.parse(await readRoot('sa-method.json'))
  assert.equal(config.protocol, 'sa-method/1')
  assert.equal(config.profile, 'sa-method@1')
  assert.deepEqual(config.specs, {
    kind: 'spec-v1',
    dir: 'docs/specs/ui',
    registry: 'docs/specs/registry.json',
  })
  assert.deepEqual(config.scenarios, { testGlobs: ['lib/live/method-bootstrap.test.js'] })
  assert.equal(config.architecture.baseline, 'docs/standards/architecture-baseline.json')
  assert.equal(config.evidence.dir, 'docs/evidence')

  const validated = validateMethodConfig(config)
  assert.equal(validated.ok, true)
  assert.equal(validated.method.specs.kind, 'spec-v1')
  assert.deepEqual(validated.method.checks, {
    spec: 'builtin:spec',
    trace: 'builtin:trace',
    architecture: 'builtin:architecture',
    docs: 'builtin:docs',
  })

  // validateMethodOverride only accepts the live.json repo override subset; top-level specs belongs to the full config.
  assert.equal(validateMethodOverride(config).ok, false)
  const repoOverride = Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'specs'))
  assert.equal(validateMethodOverride(repoOverride).ok, true)
})

test('builtin:spec accepts the registry and the first spec-v1 SPEC with consistent frontmatter and six scenarios', async () => {
  const method = validateMethodConfig(JSON.parse(await readRoot('sa-method.json'))).method
  const result = await checkSpec({ root, method })
  assert.equal(result.ok, true)
  assert.equal(result.check, 'builtin:spec')
  assert.deepEqual(result.diagnostics, [])

  const registry = JSON.parse(await readRoot('docs/specs/registry.json'))
  assert.equal(registry.protocol, 'sa-method/1')
  assert.equal(registry.specs.length, 1)
  const entry = registry.specs[0]
  assert.equal(entry.path, 'docs/specs/ui/settings-impact.md')

  const text = await readRoot(entry.path)
  const parsed = parseSpecDoc(text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.meta.spec_id, entry.spec_id)
  assert.equal(parsed.meta.version, entry.version)
  assert.equal(parsed.meta.status, entry.status)
  assert.equal(parsed.meta.ownership, entry.ownership)
  assert.deepEqual(parsed.acs.map(ac => ac.id), SCENARIO_IDS)
  assert.ok(parsed.acs.some(ac => ac.evidence === '人工'))
  assert.ok(parsed.acs.some(ac => /\-H\d+$/.test(ac.id)))
  assert.ok(parsed.acs.some(ac => /\-E\d+$/.test(ac.id)))
  assert.ok(parsed.acs.some(ac => /\-INV-\d+$/.test(ac.id)))
})

test('builtin:trace covers every registered scenario id and reports no unknown ids', async () => {
  const method = validateMethodConfig(JSON.parse(await readRoot('sa-method.json'))).method
  const result = await checkTrace({ root, method })
  assert.equal(result.ok, true)
  assert.equal(result.check, 'builtin:trace')
  assert.deepEqual(result.diagnostics, [])
  assert.deepEqual(result.coverage.map(item => item.id).sort(), [...SCENARIO_IDS].sort())
  assert.ok(result.coverage.every(item => item.covered))
  assert.deepEqual(result.unknown, [])
  assert.deepEqual(result.uncovered, [])
})

test('builtin:architecture skips deterministically with baseline and builtin:docs checks fragments, links and evidence', async () => {
  const method = validateMethodConfig(JSON.parse(await readRoot('sa-method.json'))).method
  const architecture = await checkArchitecture({ root, method })
  assert.equal(architecture.ok, true)
  assert.equal(architecture.skipped, true)
  assert.match(architecture.skipReason, /architecture/)
  assert.match(architecture.baselineSkipReason, /docs\/standards\/architecture-baseline\.json/)

  const docs = await checkDocs({ root, method })
  assert.equal(docs.ok, true)
  assert.equal(docs.check, 'builtin:docs')
  assert.deepEqual(docs.diagnostics, [])
  assert.deepEqual(docs.evidenceDir, { configured: true, dir: 'docs/evidence', exists: true })
  const fragmentNames = (await readdir(resolve(root, 'changelog.d')))
    .filter(name => name.endsWith('.md') && name !== 'README.md').sort()
  assert.deepEqual(docs.documents.fragments.map(item => item.file).sort(), fragmentNames.map(name => `changelog.d/${name}`).sort())

  const stdout = execFileSync(process.execPath, ['scripts/check-method.mjs'], { cwd: root, encoding: 'utf8' })
  assert.match(stdout, /ok\s+builtin:spec/)
  assert.match(stdout, /ok\s+builtin:trace/)
  assert.match(stdout, /ok\s+builtin:architecture \(skipped:/)
  assert.match(stdout, /ok\s+builtin:docs/)
})

test('gates, CI and the three entry docs keep the method checks wired to the same command and references', async () => {
  const gates = await readRoot('scripts/gates.mjs')
  const ci = await readRoot('.github/workflows/ci.yml')
  assert.match(gates, /\['method checks', 'node', \['scripts\/check-method\.mjs'\]\]/)
  assert.match(ci, /run:\s*node scripts\/check-method\.mjs/)
  assert.ok(gates.includes('scripts/check-method.mjs'))
  assert.ok(ci.includes('node scripts/check-method.mjs'))

  const refs = ['docs/plans/methodology-implementation.md', 'sa-method.json', 'docs/specs/registry.json']
  for (const rel of ['AGENTS.md', 'docs/README.md', 'docs/self-development.md']) {
    const text = await readRoot(rel)
    for (const ref of refs) assert.ok(text.includes(ref), `${rel} must reference ${ref}`)
  }
})

test('legacy ac-table defaults and spec-v1 shadow/enforce normalization stay intact', () => {
  const legacy = resolveEffectiveMethod({ specs: { kind: 'ac-table', path: 'docs/specs/use-cases' } })
  assert.equal(legacy.mode, 'enforce')
  assert.deepEqual(legacy.specs, { kind: 'ac-table', dir: 'docs/specs/use-cases' })

  const specs = { kind: 'spec-v1', path: 'docs/specs/ui', registry: 'docs/specs/registry.json' }
  const shadow = resolveEffectiveMethod({ repo: { mode: 'shadow' }, specs })
  assert.equal(shadow.mode, 'shadow')
  assert.deepEqual(shadow.specs, {
    kind: 'spec-v1',
    dir: 'docs/specs/ui',
    registry: 'docs/specs/registry.json',
  })

  const enforce = resolveEffectiveMethod({ repo: { mode: 'enforce' }, specs })
  assert.equal(enforce.mode, 'enforce')
  assert.deepEqual(enforce.specs, shadow.specs)

  const invalidMode = resolveEffectiveMethod({ repo: { mode: 'off' }, specs })
  assert.equal(invalidMode.mode, 'enforce')
})
