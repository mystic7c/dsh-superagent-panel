export const coverageFor = ac => ac.conditions?.map(c=>c.id) ?? ['precondition','expected-result','side-effects']
export function normalRows(report) {
  const rows=report?.acs??report?.results
  if (!Array.isArray(rows)) return []
  return rows.filter(row=>row && typeof row==='object').map(row=>({...row,
    acId:row.acId??row.id,evidenceRefs:row.evidenceRefs??(typeof row.evidenceRef==='string'?[row.evidenceRef]:[]),
    checks:Array.isArray(row.checks)?row.checks.filter(c=>c && typeof c==='object'):[]}))
}

export function incomplete(ac,row) {
  if (row.result!=='passed') return []
  if (!Array.isArray(row.checks) || row.checks.length>30) return ['checks']

  return coverageFor(ac).filter(action=>!row.checks?.some(c=>c?.action===action && c.observed?.trim?.() && Array.isArray(c.evidenceRefs) && c.evidenceRefs.some(ref=>typeof ref==='string' && ref.trim()) && c.result==='passed'))
}
