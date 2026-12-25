// A single turn returns either a delivery or a control action. The host owns
// role selection policy, permissions, worktree identity and all transitions.
const string = { type:'string' }
const list = { type:'array', items:string }
const properties = {
  action:{type:'string',enum:['continue','complete','request_specialist','request_collaboration','blocked']},
  reason:string, problem:string, attempted:list, expectedOutput:string, requiredRoles:list, report:string,
}
export const actionSchema = {type:'object',additionalProperties:false,properties,required:Object.keys(properties)}
export const actionInstructions = [
  'Host 执行动作协议（优先于交付物的外层排版）。开始、发现新证据、测试失败、返工和协助返回时重新判断。必须选择动作并给出 reason。',
  '证据充分则自行工作，完成后用 complete，report 字符串内原样包含该节点要求的完整报告和 JSON 围栏。continue 表示继续自行处理，须在本轮完成并附同样的交付报告。',
  '缺少可独立核实的单一事实选择 request_specialist。需要并行调查不同原因、证据冲突或专项调查后仍需交叉验证选择 request_collaboration。不要仅因文件多而组队。',
  'request_specialist 和 request_collaboration 是本轮最终 JSON 的 action 值，并非可调用工具，不要搜索同名工具。申请时 problem、expectedOutput 为字符串，attempted 必须是已尝试步骤的字符串数组，requiredRoles 必须是岗位 id 字符串数组。只读协助由 Host 保存检查点；此时结束本轮，report 留空，不同时提交普通报告。权限不足、环境故障或需业务裁决用 blocked 并说明原因，不委派。',
  '仅返回一个 JSON 对象。未用字符串填空串，未用数组填空数组。字段：'+Object.keys(properties).join('、'),
].join('\n')

export function agentAction(text) {
  let obj
  try { obj=JSON.parse(String(text).trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')) }
  catch { throw Error('缺少结构化执行动作') }
  if(!obj || !properties.action.enum.includes(obj.action) || typeof obj.reason!=='string'||!obj.reason.trim())
    throw Error('执行动作或决策依据缺失')
  const {action,reason}=obj
  if(action==='blocked') return {action,reason}
  if(action==='continue'||action==='complete'){
    if(typeof obj.report!=='string'||!obj.report.trim()) throw Error('自主交付缺少节点报告')
    return {action,reason,report:obj.report}
  }
  if(obj.report || Object.keys(obj).some(k=>!Object.hasOwn(properties,k))) throw Error('协助动作不得附加交付或授权')
  const {problem,expectedOutput,requiredRoles}=obj
  const attempted = typeof obj.attempted === 'string' ? [obj.attempted] : obj.attempted
  return {action,reason,request:{requestedLevel:action==='request_specialist'?'L1':'L2',
    problem,attempted,expectedOutput,requiredRoles,reason,blocking:true,requestedCapabilities:['repository.read']}}
}
