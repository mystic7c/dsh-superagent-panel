/** Stable deployment occurrence identity. Poll times and reachability are observations, not deployment identities. */
import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

const text = value => typeof value === 'string' ? value.trim() : ''
const id = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? String(value) : text(value)

/** Return an identity only for a successful, version/environment-bound deployment with a platform occurrence. */
export function deploymentBindingOf(deployment) {
  if (!deployment || typeof deployment !== 'object'
    || (text(deployment.state) && !['success', 'succeeded', 'deployed'].includes(text(deployment.state)))
    || deployment.matchesHead === false || (deployment.deployJob && deployment.deployJob.status !== 'success')) return null
  const commit = text(deployment.commit) || text(deployment.sha)
  const environment = text(deployment.environment)
  if (!commit || !environment) return null
  const deploymentId = id(deployment.deploymentId)
  const pipelineId = id(deployment.pipelineId)
  const jobId = id(deployment.deployJob?.id)
  const completedMs = Date.parse(deployment.completedAt ?? '')
  const completedAt = Number.isFinite(completedMs) ? new Date(completedMs).toISOString() : ''
  if (!deploymentId && !(pipelineId && jobId) && !completedAt) return null
  const occurrence = { commit, environment, deploymentId, pipelineId, jobId, completedAt }
  return { ...occurrence, key: createHash('sha256').update(canonicalJson(occurrence)).digest('hex') }
}
