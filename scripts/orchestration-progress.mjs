// Checks ledger completeness and evidence references, never whether the product passed an AC.
export function auditOrchestrationProgress({ requirements, progress, exists }) {
  const errors = []
  const canonical = [...requirements.matchAll(/^\| (AC-ORCH-\d{3}) \|/gm)].map(match => match[1])
  const implementationLabels = ['已有实现', '部分实现', '尚未实现']
  const validationLabels = ['首交通过', '自动化已验', '待真实验收', '待验']
  const implementation = Object.fromEntries(implementationLabels.map(label => [label, 0]))
  const validation = Object.fromEntries(validationLabels.map(label => [label, 0]))
  const evidence = new Set([...progress.matchAll(/^### E-([A-Z0-9-]+)$/gm)].map(match => match[1]))
  const rows = progress.split('\n').filter(line => /^\| AC-ORCH-\d{3} \|/.test(line))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
  if (canonical.length !== 59 || new Set(canonical).size !== 59) errors.push('requirements must declare 59 unique AC-ORCH IDs')
  if (rows.length !== canonical.length) errors.push(`ledger has ${rows.length} rows; expected ${canonical.length}`)
  const seen = new Set()
  for (const row of rows) {
    const [id, scenario, implemented, validated, scope, proof, remaining] = row
    if (row.length !== 7 || !scenario || !scope || !proof || !remaining) errors.push(`${id}: scenario, scope, evidence and remaining conditions are required`)
    if (seen.has(id)) errors.push(`duplicate ${id}`)
    seen.add(id)
    if (!canonical.includes(id)) errors.push(`unknown ${id}`)
    if (!implementationLabels.includes(implemented)) errors.push(`${id}: unknown implementation status ${implemented}`)
    else implementation[implemented]++
    if (!validationLabels.includes(validated)) errors.push(`${id}: unknown validation status ${validated}`)
    else validation[validated]++
    if (implemented === '尚未实现' && validated !== '待验') errors.push(`${id}: unimplemented work cannot claim verification`)
    const refs = [...(proof ?? '').matchAll(/\(#e-([a-z0-9-]+)\)/g)].map(match => match[1].toUpperCase())
    if (!refs.length) errors.push(`${id}: no evidence catalog reference`)
    for (const ref of refs) if (!evidence.has(ref)) errors.push(`${id}: missing evidence E-${ref}`)
    if (validated === '首交通过' && !refs.includes('C1')) errors.push(`${id}: C1 acceptance must cite E-C1`)
  }
  for (const id of canonical) if (!seen.has(id)) errors.push(`missing ${id}`)
  for (const [prefix, counts] of [['实现', implementation], ['验证', validation]]) {
    const summary = progress.match(new RegExp(`^${prefix}：(.+)$`, 'm'))?.[1] ?? ''
    for (const [label, count] of Object.entries(counts)) {
      if (!new RegExp(`${label}\\s+${count}(?=\\D|$)`).test(summary)) errors.push(`${prefix} summary disagrees for ${label}: expected ${count}`)
    }
  }
  if (typeof exists !== 'function') errors.push('evidence path resolver is required')
  else for (const match of progress.matchAll(/\]\(([^)\n]+)\)/g)) {
    const href = match[1]
    if (href.startsWith('#') || /^https?:\/\//.test(href)) continue
    if (!exists(href.split('#')[0])) errors.push(`missing or unsafe evidence path ${href}`)
  }
  return { errors, rowCount: rows.length, implementation, validation }
}
