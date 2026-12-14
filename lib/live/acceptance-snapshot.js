import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

/** The candidate/contract and immutable evidence index a person is signing, independent of polling time. */
export function acceptanceSnapshotOf(contract, refs = []) {
  return createHash('sha256').update(canonicalJson({
    revision: Number(contract?.revision), specDigest: String(contract?.specDigest ?? ''),
    target: String(contract?.target ?? ''), environment: String(contract?.environment ?? ''),
    confirmationRef: String(contract?.confirmationRef ?? ''),
    records: refs.filter(ref => ['verification', 'exception'].includes(ref.kind))
      .map(ref => ({ id: String(ref.id), digest: String(ref.digest) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  })).digest('hex')
}
