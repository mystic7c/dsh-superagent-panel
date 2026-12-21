import test from 'node:test'
import assert from 'node:assert/strict'
import { matchGoalToSpec } from './spec-match.js'

const uses = [
  { uc: 'UC-GL-QUERY-001', title: 'GL 授权范围内的日记账只读查询' },
  { uc: 'UC-AGENT-CORE-001', title: 'Agent 接入、能力发现与请求授权' },
  { uc: 'UC-SYS-CLI-TOKEN-001', title: '登录用户获取本人 CLI Token' },
  { uc: 'UC-AP-QUERY-001', title: 'AP 只读业务查询' },
  { uc: 'UC-AP-IMPORT-001', title: '应付标准发票批量导入（到 CUX 草稿）' },
  { uc: 'UC-AR-INV-001', title: '应收发票批量导入（到 CUX 草稿）' },
  { uc: 'UC-IMPORT-008', title: 'GL 日记账导入完整深度只读预检' },
  { uc: 'UC-SYS-PAGE-001', title: '列表查询统一分页方案' },
]

test('objective mentioning GL CLI read-only query matches the GL query UC and not its neighbours', () => {
  const result = matchGoalToSpec('实现 Agent 开放平台（CLI）GL 只读查询能力', uses)
  assert.equal(result.hits[0]?.uc, 'UC-GL-QUERY-001')
  assert.deepEqual(result.hits.map(hit => hit.uc), ['UC-GL-QUERY-001'])
  for (const term of ['gl', '只读', '查询']) assert.ok(result.hits[0].terms.includes(term), `missing term ${term}`)
})

test('ambiguous AP/AR import wording offers both UCs, and an unrelated export stays unmatched', () => {
  const both = matchGoalToSpec('实现发票批量导入', uses)
  assert.deepEqual(both.hits.map(hit => hit.uc), ['UC-AP-IMPORT-001', 'UC-AR-INV-001'])
  const unrelated = matchGoalToSpec('新增发票导出 PDF 功能', uses)
  assert.deepEqual(unrelated.hits, [])
  const login = matchGoalToSpec('修复登录页面样式', uses)
  assert.deepEqual(login.hits, [])
})

test('D-10: a single shared word cannot bind a broad UC, but a complete short title can match', () => {
  const titles = [{ uc: 'UC-ORD', title: '下单' }, { uc: 'UC-ORDER-AUDIT', title: '下单审计与财务核对' }]
  assert.deepEqual(matchGoalToSpec('把下单收敛', titles).hits.map(hit => hit.uc), ['UC-ORD'])
  assert.deepEqual(matchGoalToSpec('下单异常', titles).hits, [])
})
