/** Local mutation and durable receipt share one transaction. This does not execute or confirm external effects. */
import { randomUUID } from 'node:crypto'
import { commandFailure, receiptContext, requestSnapshot, MAX_COMMAND_BYTES } from './request.js'

function authorizeNow(authorize, context, operation) {
  if (typeof authorize !== 'function') throw commandFailure('KERNEL_NOT_FOUND', '请求不可见', 404)
  const allowed = authorize(Object.freeze({ ...context, operation }))
  if (allowed && typeof allowed.then === 'function') {
    Promise.resolve(allowed).catch(() => {})
    throw commandFailure('KERNEL_ASYNC_AUTHORIZATION', '事务内授权须同步核对当前状态')
  }
  if (allowed !== true) throw commandFailure(operation === 'read' ? 'KERNEL_NOT_FOUND' : 'KERNEL_ACCESS_DENIED', operation === 'read' ? '请求不可见' : '没有当前操作权限', operation === 'read' ? 404 : 403)
}
// octet_length(column) reads the byte count from SQLite metadata; CASE keeps oversized values out of the JS row.
// https://www.sqlite.org/lang_corefunc.html#octet_length
const boundedText = (column, limit) => `CASE WHEN typeof(${column}) = 'text' AND octet_length(${column}) <= ${limit} THEN ${column} END`
const query = `SELECT r.principal_id, r.scope, r.request_id,
  ${boundedText('r.request_digest', 71)} AS request_digest, ${boundedText('r.request_json', MAX_COMMAND_BYTES)} AS request_json,
  ${boundedText('r.result_digest', 71)} AS result_digest, ${boundedText('r.result_json', MAX_COMMAND_BYTES)} AS result_json,
  ${boundedText('r.created_at', 32)} AS created_at,
  CASE WHEN typeof(r.event_seq) = 'integer' AND r.event_seq > 0 THEN CAST(r.event_seq AS TEXT) END AS event_seq,
  e.principal_id AS event_principal, e.scope AS event_scope, e.kind AS event_kind,
  ${boundedText('e.payload_json', MAX_COMMAND_BYTES)} AS event_payload, ${boundedText('e.created_at', 32)} AS event_created_at
  FROM receipts r LEFT JOIN events e ON e.seq = r.event_seq
    AND e.principal_id = r.principal_id AND e.scope = r.scope AND e.kind = 'command.applied'
  WHERE r.principal_id = ? AND r.scope = ? AND r.request_id = ?`

function find(q, context) { return q.get(query, context.principalId, context.scope, context.requestId) }
function decode(row) {
  if (!row) return undefined
  try {
    if (typeof row.request_json !== 'string' || typeof row.result_json !== 'string' || typeof row.event_payload !== 'string'
      || typeof row.created_at !== 'string' || row.created_at !== row.event_created_at
      || new Date(row.created_at).toISOString() !== row.created_at) throw new Error('receipt size/type/time mismatch')
    const request = requestSnapshot(JSON.parse(row.request_json)), result = requestSnapshot(JSON.parse(row.result_json))
    const event = JSON.parse(row.event_payload)
    if (!event || typeof event !== 'object' || Array.isArray(event) || Object.keys(event).length !== 3
      || request.json !== row.request_json || request.digest !== row.request_digest
      || result.json !== row.result_json || result.digest !== row.result_digest
      || row.event_principal !== row.principal_id || row.event_scope !== row.scope || row.event_kind !== 'command.applied'
      || event.requestId !== row.request_id || event.requestDigest !== row.request_digest || event.resultDigest !== row.result_digest
      || typeof row.event_seq !== 'string' || !/^[1-9]\d*$/.test(row.event_seq)) throw new Error('receipt binding mismatch')
    return { requestId: row.request_id, scope: row.scope, state: 'applied', result: result.value, eventSeq: row.event_seq, createdAt: row.created_at }
  } catch (error) { throw commandFailure('KERNEL_RECEIPT_CORRUPT', '原请求回执不可核对：保留原件，不重复执行', 503) }
}

/** Context is supplied by a protected caller. authorize and perform are trusted synchronous command implementations. */
export class KernelReceipts {
  constructor(store) { this.store = store }
  read({ context, requestId, authorize }) {
    const key = receiptContext(context, requestId)
    return this.store.transaction(q => { authorizeNow(authorize, key, 'read'); return decode(find(q, key)) })
  }
  apply({ context, requestId, command, authorize, perform }) {
    const key = receiptContext(context, requestId), snapshot = requestSnapshot(command)
    return this.store.transaction(q => {
      authorizeNow(authorize, key, 'read')
      const existing = find(q, key)
      if (existing) {
        const receipt = decode(existing)
        if (existing.request_digest !== snapshot.digest) throw commandFailure('KERNEL_REQUEST_CONFLICT', '同一请求键已用于不同内容', 409)
        return receipt
      }
      authorizeNow(authorize, key, 'write')
      if (typeof perform !== 'function') throw commandFailure('KERNEL_COMMAND_INVALID', '缺少已核验的本地命令处理器')
      const applied = perform(q, snapshot.value)
      if (applied && typeof applied.then === 'function') {
        Promise.resolve(applied).catch(() => {})
        throw commandFailure('KERNEL_ASYNC_COMMAND', '命令事务回调须同步；外部动作另行核对')
      }
      const result = requestSnapshot(applied), at = new Date().toISOString(), owner = this.store.metadata()
      const event = q.get(`INSERT INTO events (event_id, principal_id, scope, owner_epoch, kind, created_at, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING CAST(seq AS TEXT) AS seq`, randomUUID(), key.principalId, key.scope,
        owner.ownerEpoch, 'command.applied', at, JSON.stringify({ requestId, requestDigest: snapshot.digest, resultDigest: result.digest }))
      q.get(`INSERT INTO receipts (principal_id, scope, request_id, request_digest, request_json, result_digest, result_json, event_seq, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING request_id`, key.principalId, key.scope, requestId,
        snapshot.digest, snapshot.json, result.digest, result.json, event.seq, at)
      return decode(find(q, key))
    })
  }
}
