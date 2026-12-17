import { pipelineStatusOf } from './gitlab.js'

// A change workflow stops at an open, reviewed MR. A green branch pipeline is insufficient.
export async function gitlabReady(client, { iid, head, source, target, required }) {
  const wait = reason => ({ state: 'wait', external: true, reason })
  if (!Number.isSafeInteger(iid) || iid < 1 || !head || !source || !target) return wait('缺少 MR 或交付分支信息')
  const matches = mr => mr?.iid === iid && mr.state === 'opened' && mr.sha === head
    && mr.sourceBranch === source && mr.targetBranch === target && !mr.hasConflicts
  const latest = async () => {
    const list = await client.listMergeRequestPipelines(iid)
    const { pipelineId } = pipelineStatusOf(list)
    return list.find(item => item.id === pipelineId)
  }
  if (!matches(await client.getMergeRequest(iid))) return wait('MR 状态、分支或提交与候选不符，或存在冲突')
  const pipeline = await latest()
  if (!pipeline?.id || pipeline.sha !== head) return wait('等待当前 MR 提交的流水线')
  if (!['success', 'failed'].includes(pipeline.status)) return wait('等待 MR 流水线完成')
  const { jobs, truncated } = await client.listPipelineJobs(pipeline.id)
  if (truncated || !jobs?.length) return wait('MR 作业清单不完整')
  const current = await latest()
  if (current?.id !== pipeline.id || current.sha !== head || current.status !== pipeline.status
      || !matches(await client.getMergeRequest(iid))) return wait('检查期间 MR 或流水线已变化')
  const failed = jobs.filter(j => j.status === 'failed' && (!j.allowFailure || required.includes(j.name)))
  if (failed.length) return { state: 'failed', failureClass: 'code-defect',
    reason: 'MR 检查失败：' + failed.map(j => j.name).join('、') }
  if (pipeline.status !== 'success') return wait('MR 流水线未通过')
  for (const name of required) {
    const named = jobs.filter(j => j.name === name)
    if (!named.length || named.some(j => j.status !== 'success')) return wait('必需检查未通过：' + name)
  }
  return { state: 'succeeded', summary: 'GitLab MR !' + iid + ' 检查通过，等待授权合并',
    outputs: { endpoint: 'pr-ready', sha: head, pipelineId: pipeline.id,
      pr: { number: iid, state: 'opened', base: target, head } } }
}
