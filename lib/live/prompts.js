/**
 * System-prompt section order (worker-bots spec §9.5).
 *
 * One place for the numbers: a bot's role/skills paragraphs must land *after* the executor brief and *before*
 * nothing else the host owns, and a section appended at the wrong order silently changes precedence. The values are
 * frozen so a typo cannot renumber the contract.
 */
export const PROMPT_ORDERS = Object.freeze({
  brief: 100,
  task: 120,
  method: 130,
  conventions: 140,
  botRole: 160,
  skills: 170,
})

export const PROMPT_SECTION_NAMES = Object.freeze({
  brief: 'superagent:worker',
  method: 'superagent:worker:method',
  botRole: 'superagent:worker:bot',
  skills: 'superagent:worker:skills',
})

/**
 * The system-level Method Pack section (methodology §7.2): brief 100 → method 130 → conventions 140 → botRole 160 →
 * skills 170. No summary means no section, so repositories without method configuration keep the legacy prompt.
 * @param {string} [summary]
 * @returns {{name:string, order:number, text:string}[]}
 */
export function methodPromptSections(summary) {
  const body = typeof summary === 'string' ? summary.trim() : ''
  if (!body) return []
  return [{
    name: PROMPT_SECTION_NAMES.method,
    order: PROMPT_ORDERS.method,
    text: 'Method Pack（优先级：系统硬边界 > Method Pack > 仓库 AGENTS.md/workerInstructions > Bot notes/目标纠偏）：\n'
      + body,
  }]
}

/**
 * Sections one bot contributes on top of the executor brief (§9.4/§9.5). Empty fields produce no section, so a
 * bot without prompt/skills changes nothing about a run.
 * @param {{role?:string, skills?:string[]}} [extra]
 * @returns {{name:string, order:number, text:string}[]}
 */
export function botPromptSections(extra = {}) {
  const sections = []
  const role = typeof extra.role === 'string' ? extra.role.trim() : ''
  if (role) {
    sections.push({ name: PROMPT_SECTION_NAMES.botRole, order: PROMPT_ORDERS.botRole,
      text: `Bot role (this run):\n${role}` })
  }
  const skills = Array.isArray(extra.skills) ? extra.skills.filter(item => typeof item === 'string' && item.trim()) : []
  if (skills.length) {
    sections.push({ name: PROMPT_SECTION_NAMES.skills, order: PROMPT_ORDERS.skills,
      text: `优先考虑这些 Skill：${skills.map(item => item.trim()).join('、')}` })
  }
  return sections
}
