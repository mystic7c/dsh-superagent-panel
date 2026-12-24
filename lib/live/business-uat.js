import { businessChecks, missingBusinessChecks } from './ebs-profile.js'
import { archiveUatEvidence } from './uat-artifacts.js'
import { stopLocalUat } from './local-uat.js'

const prerequisites = ['environment','account-scope','approval-role','dependencies','period','sample']
const conditions = {
  'AC-AR-RCPT-001':['customer','method','bank','receipt-date','gl-date','currency','no-persistence'],
  'AC-AR-RCPT-016':['creator-draft','creator-rejected','non-creator-403','pending-409','no-side-effects'],
}
export const coverageFor = ac => conditions[ac.id] ??
  (ac.evidence==='UAT' ? businessChecks(ac.id) : ['precondition','expected-result','side-effects'])

const token = value => typeof value==='string' && /^[a-zA-Z0-9][\w.-]{0,95}$/.test(value)
const refs = row => Array.isArray(row?.evidenceRefs) && row.evidenceRefs.length>0 && row.evidenceRefs.every(token)
const observed = row => typeof row?.observed==='string' && row.observed.trim() && refs(row)
export function blocker(kind) {
  const routes = {
    environment:['waiting-external','检查服务和数据库连接，恢复后重做只读预检'],
    dependencies:['waiting-external','核对数据库包、授权、接口及会计期间'],
    permission:['waiting-human','核对测试账号职责或补充本次授权'],
    sample:['waiting-human','缺少样本，核对备样范围和授权'],
    evidence:['waiting-human','仅补充缺失证据，不重新执行业务写入'],
    report:['waiting-human','核对原报告格式及已有证据'],
    defect:['waiting-human','记录业务缺陷，修复后补验'],
    specification:['waiting-human','确认规格冲突后修订契约'],
    unknown:['waiting-human','核对副作用，重复失败时请求专项协助或按需协同'],
  }
  const key=Object.hasOwn(routes,kind)?kind:'unknown'
  return {kind:key,status:routes[key][0],reason:routes[key][1]}
}

export function stageBrief({goal,node,contract}) {
  const stage=node.businessPhase
  if (!stage || contract.recovery || node.taskRole!=='local-uat') return ''
  const history=JSON.stringify((node.businessHistory??[]).map(h=>({phase:h.phase,blocker:h.blocker,plan:h.plan,samples:h.samples})))
  const common=[
    '业务 UAT 阶段 '+stage+'，仅限目标 '+goal.id+' 的测试环境，禁止新增账号、直接写库和生产访问。',
    '仓库规格按冻结版本 '+contract.target+' 读取。逐项核对：'+JSON.stringify(contract.acs.map(a=>[a.uc,a.id,a.title,a.evidence])),
    '历史备样计划及已核对业务编号：'+history+'。已有记录先对账，禁止重复创建、审批、推送或核销。',
    '仅串行使用 0001911、admin，恢复原授权。前端使用 ego-browser。仅用当前实例 localhost:'+contract.localRun?.frontendPort+
      ' 和后端 localhost:'+contract.localRun?.port+'。通过 node ~/.dsh/profiles/desktop/node_modules/@mystic7c/dsh-superagent-panel/scripts/project-login.mjs '+goal.id+' <账号> <命令> 使用 EBS_UAT_TOKEN。',
    '证据仅写 '+contract.localRun?.evidenceDir+'，脱敏，扁平相对文件名。输出一个 json 围栏。预检和备样不计入验收。',
  ]
  if (stage==='preflight') return [...common,
    '只读预检，不做业务写入。检查账号登录和组织权限、审批关系、接口、会计期间、主数据。按规格和实现定位必需的数据库对象，使用只读字典核实包头包体 VALID、授权、同义词。核销回读需要已核销收款和关联发票。不可核实的条件报告 blocked。',
    '每项 AC 提交一行，checks 每项一次：'+prerequisites.join(', ')+
      '。不适用须在 observed 说明原因并给依据。只有 sample 允许 missing。缺样给出受限 plan（acId、action 为短英文标识，purpose 为用途），不得扩展验收范围。',
    '{"phase":"preflight","rows":[{"acId":"AC-...","checks":[{"action":"sample","result":"passed|missing|blocked","observed":"实际观察","evidenceRefs":["proof.json"]}]}],"plan":[]}',
  ].join('\n')
  if (stage==='prepare') return [...common,
    '只执行上一步已批准的 plan，按目标隔离样本。通过正式 UAT 接口备样并回读核对，禁止修改其他单据。每步记录账号、业务编号、EBS 编号或明确未推送、保留或清理策略。未知结果停止操作，不得盲重试。',
    '{"phase":"prepare","samples":[{"acId":"AC-...","action":"原计划标识","account":"0001911","ref":"业务编号","ebsRef":"EBS编号或not-posted","retention":"retain|restore","result":"passed|blocked","observed":"回读结果","evidenceRefs":["sample.json"]}]}',
  ].join('\n')
  return ''
}

export function stageDecision(phase, report, ids, permissions, previous=[]) {
  const bad=kind=>({block:blocker(kind)})
  if (phase!==report?.phase || !ids.length || !Array.isArray(report?.[phase==='prepare'?'samples':'rows'])) return bad('report')
  if (phase==='prepare') {
    if (!permissions.allowedActions.includes('prepare-samples') || !previous.length) return bad('permission')
    const samples=report.samples
    if (samples.length!==previous.length || previous.some(p=>!samples.some(s=>s?.action===p.action && s.acId===p.acId)) ||
        samples.some(s=>!observed(s) || s.result!=='passed' || !token(s.ref) || !token(s.ebsRef) ||
          !['retain','restore'].includes(s.retention) || !['0001911','admin'].includes(s.account) ||
          !permissions.accountRefs.some(a=>a.endsWith(':'+s.account)))) return bad('unknown')
    return {next:'verify',samples:samples.map(({action,acId,account,ref,ebsRef,retention})=>({action,acId,account,ref,ebsRef,retention})),evidence:samples}
  }
  const missing=new Set()
  if (report.rows.length!==ids.length) return bad('report')
  for (const id of ids) {
    const checks=report.rows.find(r=>r?.acId===id)?.checks
    if (!Array.isArray(checks) || checks.length!==prerequisites.length) return bad('report')
    for (const action of prerequisites) {
      const c=checks.find(x=>x?.action===action)
      if (!observed(c)) return bad('evidence')
      if (action==='sample' && c.result==='missing') missing.add(id)
      else if (c.result!=='passed') return bad(({environment:'environment','account-scope':'permission','approval-role':'permission',sample:'sample'})[action]??'dependencies')
    }
  }
  const plan=report.plan??[]
  if (!Array.isArray(plan) || plan.length>30 || new Set(plan.map(p=>p?.action)).size!==plan.length ||
      plan.some(p=>!missing.has(p?.acId)||!token(p.action)||typeof p.purpose!=='string'||!p.purpose.trim()||p.purpose.length>200) ||
      [...missing].some(id=>!plan.some(p=>p.acId===id))) return bad('sample')
  const scoped=plan.map(({acId,action,purpose})=>({acId,action,purpose}))
  if (missing.size && !permissions.allowedActions.includes('prepare-samples')) return {...bad('permission'),plan:scoped}
  return {next:missing.size?'prepare':'verify',plan:scoped,evidence:report.rows}
}

export async function finishStage({store,stateDir,node,ticket,contract,goal,report,artifact}) {
  const phase=node.businessPhase
  const history=node.businessHistory??[]
  const run=store.ensureLoaded().nodes.find(n=>n.taskRole==='start-local-uat')?.outputs?.localRun
  const result=stageDecision(phase,report,contract.acs.map(a=>a.id),goal.uatPermissions,history.at(-1)?.plan)
  const retry=phase==='preflight' && ['environment','report'].includes(result.block?.kind) && !history.some(h=>h.retry)
  const {accountRefs,allowedActions}=goal.uatPermissions
  const record={retry,blocker:result.block?.kind,accountRefs,allowedActions,goalId:goal.id,phase,ticketId:ticket.id,instanceId:run?.instanceId,target:contract.target,revision:contract.revision,
    artifact:artifact?.ref,plan:result.plan,samples:result.samples}
  if (!result.block) {
    if (!artifact?.ref || !run || run.candidateCommit!==contract.target) throw Error('缺少阶段报告或实例')
    record.evidence=await archiveUatEvidence({store,stateDir,run,rows:result.evidence})
  }
  {
    if (!await stopLocalUat(store)) throw Error('无法确认预检实例退出')
  }
  await store.atomic(state=>{
    const current=state.nodes.find(n=>n.id===node.id)
    if (current.ticketId!==ticket.id || current.businessPhase!==phase || state.contract.revision!==contract.revision ||
        state.contract.target!==contract.target || state.status!=='active') throw Error('阶段已变化')
    const businessHistory=[...history,record]
    if (result.block && !retry) store.applyNodePatch(state,node.id,{businessHistory,status:result.block.status,
      lastError:{class:result.block.kind,reason:result.block.reason}})
    else {
      store.applyNodePatch(state,node.id,{businessHistory,businessPhase:retry?'preflight':result.next,status:'pending',
        previousTicketId:ticket.id,ticketId:null,runId:null,summary:retry?'只读预检自动重试一次':phase==='prepare'?'样本已回读核对':'只读预检已完成',
        lastError:null,retry:false})
      store.applyNodePatch(state,'start-local-uat',
        {status:'pending',outputs:{},summary:'',outputDigest:'',lastError:null})
    }
    return state
  })
}

export function normalRows(report) {
  const rows=report?.acs??report?.results
  if (!Array.isArray(rows)) return []
  return rows.filter(row=>row && typeof row==='object').map(row=>({...row,
    acId:row.acId??row.id,evidenceRefs:row.evidenceRefs??(typeof row.evidenceRef==='string'?[row.evidenceRef]:[]),
    checks:Array.isArray(row.checks)?row.checks.filter(c=>c && typeof c==='object'):[]}))
}

export function incomplete(ac,row) {
  if (row.result!=='passed' || ac.id==='AC-IMPORT-016') return []
  if (!Array.isArray(row.checks) || row.checks.length>30) return ['checks']
  if (ac.evidence==='UAT') return missingBusinessChecks(ac.id,row.checks)
  return coverageFor(ac).filter(action=>!row.checks?.some(c=>c?.action===action && c.observed?.trim?.() && Array.isArray(c.evidenceRefs) && c.evidenceRefs.some(ref=>typeof ref==='string' && ref.trim()) && c.result==='passed'))
}
