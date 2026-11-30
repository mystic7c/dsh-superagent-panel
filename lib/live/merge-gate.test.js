import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeBlockerOf } from './merge-gate.js'

test('a conflicted merge request is a conflict even before the merge API answers', () => {
  const blocker = mergeBlockerOf({ mergeRequest: { state: 'opened', hasConflicts: true, mergeStatus: 'cannot_be_merged',
    detailedMergeStatus: 'conflict' } })
  assert.equal(blocker.reason, 'conflict')
  assert.equal(blocker.detail, 'has-conflicts')
  assert.equal(blocker.mergeStatus, 'cannot_be_merged')
})

test('need_rebase and a legacy cannot_be_merged are conflicts', () => {
  assert.equal(mergeBlockerOf({ mergeRequest: { detailedMergeStatus: 'need_rebase' } }).reason, 'conflict')
  assert.equal(mergeBlockerOf({ mergeRequest: { mergeStatus: 'cannot_be_merged' } }).reason, 'conflict')
})

test('a mergeable MR has no blocker, so the merge may be attempted', () => {
  assert.equal(mergeBlockerOf({ mergeRequest: { detailedMergeStatus: 'mergeable' } }), undefined)
  assert.equal(mergeBlockerOf({ mergeRequest: { mergeStatus: 'can_be_merged' } }), undefined)
  // No verdict at all is not a verdict: attempting the merge is how the first answer is learned.
  assert.equal(mergeBlockerOf({ mergeRequest: { iid: 1 } }), undefined)
  assert.equal(mergeBlockerOf({}), undefined)
})

test('a merge that is still being checked is transient, not blocked', () => {
  for (const status of ['checking', 'unchecked', 'preparing', 'cannot_be_merged_recheck']) {
    assert.equal(mergeBlockerOf({ mergeRequest: { mergeStatus: status } }).reason, 'transient', status)
    assert.equal(mergeBlockerOf({ mergeRequest: { detailedMergeStatus: status } }).reason, 'transient', status)
  }
})

test('policy blocks are named as policy instead of being retried', () => {
  for (const detail of ['not_approved', 'discussions_not_resolved', 'draft_status', 'blocked_status',
    'jira_association_missing', 'requested_changes']) {
    const blocker = mergeBlockerOf({ mergeRequest: { detailedMergeStatus: detail } })
    assert.equal(blocker.reason, 'policy', detail)
    assert.equal(blocker.detail, detail)
  }
  // An unknown non-mergeable value goes to a person too: guessing "transient" would retry forever.
  assert.equal(mergeBlockerOf({ mergeRequest: { detailedMergeStatus: 'some_new_gitlab_state' } }).reason, 'policy')
})

test('the merge API error is classified when the MR itself says nothing', () => {
  assert.equal(mergeBlockerOf({ error: { status: 405, message: '405 Method Not Allowed' } }).reason, 'conflict')
  assert.equal(mergeBlockerOf({ error: { status: 409, message: 'conflict' } }).reason, 'conflict')
  assert.equal(mergeBlockerOf({ error: { status: 422, message: 'Branch cannot be merged' } }).reason, 'conflict')
  assert.equal(mergeBlockerOf({ error: { status: 403, message: '403 Forbidden' } }).reason, 'policy')
  assert.equal(mergeBlockerOf({ error: { status: 401, message: '401 Unauthorized' } }).reason, 'policy')
  assert.equal(mergeBlockerOf({ error: { status: 503, message: '503 Service Unavailable' } }).reason, 'transient')
  assert.equal(mergeBlockerOf({ error: { status: 429, message: '429 Too Many Requests' } }).reason, 'transient')
  // Status 0 is GitLab unreachable or timed out: retrying later is the honest answer.
  assert.equal(mergeBlockerOf({ error: new Error('fetch failed') }).reason, 'transient')
})

test('a policy verdict on the MR wins over a conflict-shaped API message', () => {
  // GitLab's 405 text can mention the merged state while the MR's own verdict says approvals are missing.
  const blocker = mergeBlockerOf({ mergeRequest: { state: 'opened', detailedMergeStatus: 'not_approved' },
    error: { status: 405, message: '405 Method Not Allowed' } })
  assert.equal(blocker.reason, 'policy')
})
