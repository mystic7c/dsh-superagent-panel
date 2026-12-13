import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const workflow = await readFile(new URL('../.github/workflows/auto-pr.yml', import.meta.url), 'utf8')
const script = workflow.split('        run: |\n')[1]
  .split('\n').map(line => line.startsWith('          ') ? line.slice(10) : line).join('\n')

async function runBridge({ ahead = '1', compareExit = 0, existing = false, createExit = 0, branch = 'feature/ready' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'sa-auto-pr-'))
  try {
    const bin = join(directory, 'bin')
    await mkdir(bin)
    const calls = join(directory, 'calls')
    await writeFile(join(bin, 'gh'), `#!/bin/bash
set -eu
printf '%s\\n' "$*" >> "$AUTO_PR_TEST_CALLS"
case "$1 $2" in
  'api '*)
    if [ "$AUTO_PR_TEST_COMPARE_EXIT" != '0' ]; then exit "$AUTO_PR_TEST_COMPARE_EXIT"; fi
    printf '%s\\n' "$AUTO_PR_TEST_AHEAD"
    ;;
  'pr view') exit "$AUTO_PR_TEST_EXISTING_EXIT" ;;
  'pr create') exit "$AUTO_PR_TEST_CREATE_EXIT" ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 })
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        BRANCH: branch,
        GITHUB_REPOSITORY: 'example/panel',
        AUTO_PR_TEST_CALLS: calls,
        AUTO_PR_TEST_AHEAD: ahead,
        AUTO_PR_TEST_COMPARE_EXIT: String(compareExit),
        AUTO_PR_TEST_EXISTING_EXIT: existing ? '0' : '1',
        AUTO_PR_TEST_CREATE_EXIT: String(createExit),
      },
    })
    if (result.error) throw result.error
    return { ...result, calls: await readFile(calls, 'utf8') }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('an empty delivery branch succeeds without looking up or creating a PR', async () => {
  const result = await runBridge({ ahead: '0' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /no new commits/)
  assert.match(result.calls, /compare\/develop\.\.\.feature\/ready/)
  assert.doesNotMatch(result.calls, /pr (view|create)/)
})

test('a delivery branch with commits creates its PR against develop', async () => {
  const result = await runBridge()
  assert.equal(result.status, 0)
  assert.match(result.calls, /pr create --base develop --head feature\/ready/)
})

test('an existing PR is preserved', async () => {
  const result = await runBridge({ existing: true })
  assert.equal(result.status, 0)
  assert.doesNotMatch(result.calls, /pr create/)
})

test('a comparison failure remains a failure', async () => {
  const result = await runBridge({ compareExit: 4 })
  assert.equal(result.status, 4)
  assert.doesNotMatch(result.calls, /pr (view|create)/)
})

test('a create failure remains a failure', async () => {
  const result = await runBridge({ createExit: 5 })
  assert.equal(result.status, 5)
})

test('release and hotfix delivery branches compare and target main', async () => {
  for (const branch of ['release/1.6.0', 'hotfix/repair']) {
    const result = await runBridge({ branch })
    assert.equal(result.status, 0)
    assert.match(result.calls, /compare\/main\.\.\./)
    assert.match(result.calls, /pr create --base main/)
  }
})
