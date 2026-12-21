/**
 * Deterministic lexical matching between a Goal's wording and a repository's use cases.
 *
 * It is deliberately simple: lower-cased ASCII tokens (ids, product codes) plus Chinese character
 * bigrams, with generic development nouns/verbs removed and an IDF weight over the repository's UC
 * titles. No model call: the same objective and spec always produce the same candidates, and the
 * result is a proposal the confirmation card shows to the goal author.
 */

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'at', 'by', 'from', 'with',
  'is', 'are', 'be', 'as', 'it', 'this', 'that', 'we', 'i', 'add', 'fix', 'implement', 'support',
  'feature', 'goal', 'please', 'make', 'new', 'use', 'using', 'create', 'update', 'change',
  'improve', 'allow', 'via', 'into', 'than', 'then', 'also', 'all',
])

const STOP_BIGRAMS = new Set([
  '实现', '支持', '增加', '新增', '一个', '这个', '那个', '我们', '可以', '能够', '需要',
  '进行', '完成', '功能', '能力', '系统', '相关', '问题', '处理', '提供', '使用', '通过',
  '以及', '或者', '所有', '目前', '现在', '希望', '帮忙', '请帮', '帮我', '一下', '方式',
  '方案', '优化', '修复', '修改', '调整', '完善', '补充', '统一', '设计', '开发', '测试',
  '部署', '目标', '要求', '工作', '收敛', '新增',
])

// Particles split a Chinese run so bigrams do not bridge「的」「和」and turn into noise.
const STOP_CHARS = /[的了吗呢吧和与及或在是并且等之其以于而则被让给我你他她它们请把将对从到按由每个项此这那]/g

/** @param {string} text */
function normalize(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
}

/**
 * Meaningful matching terms of a title or objective.
 * @param {string} text
 * @returns {Set<string>}
 */
export function specMatchTerms(text) {
  const base = normalize(text)
  /** @type {Set<string>} */
  const out = new Set()
  for (const match of base.matchAll(/[a-z0-9]+/g)) {
    const word = match[0]
    if (word.length >= 2 && !/^\d+$/.test(word) && !STOP_WORDS.has(word)) out.add(word)
  }
  for (const match of base.matchAll(/[\u3400-\u9fff]+/g)) {
    for (const part of match[0].split(STOP_CHARS)) {
      if (part.length < 2) continue
      for (let index = 0; index < part.length - 1; index += 1) {
        const bigram = part.slice(index, index + 2)
        if (!STOP_BIGRAMS.has(bigram)) out.add(bigram)
      }
    }
  }
  return out
}

/**
 * Match an objective against a repository's UC index.
 *
 * A UC is a candidate only when the shared terms are specific enough: every candidate must
 * cover at least 35% of the objective. A single term must name the entire title. Further UCs join
 * the proposal only when they score close to the leader (>= 65%) with at least two terms, so a
 * tie like "AP/AR 发票批量导入" offers both while an unrelated AP query is not swept in.
 *
 * @param {string} objective
 * @param {Array<{ uc?: string, title?: string }>} uses
 * @returns {{ hits: Array<{ uc: string, title: string, score: number, terms: string[] }>, queryTerms: string[] }}
 */
export function matchGoalToSpec(objective, uses) {
  const docs = (Array.isArray(uses) ? uses : [])
    .filter(item => item && typeof item.uc === 'string' && item.uc.trim())
    .map(item => ({
      uc: item.uc.trim(),
      title: String(item.title ?? '').trim(),
      terms: specMatchTerms(item.uc.replace(/^(?:UC|AC)[-_]/i, '') + ' ' + String(item.title ?? '')),
    }))
  const queryTerms = specMatchTerms(objective)
  if (docs.length === 0 || queryTerms.size < 2) return { hits: [], queryTerms: [...queryTerms] }
  /** @type {Map<string, number>} */
  const df = new Map()
  for (const doc of docs) for (const term of doc.terms) df.set(term, (df.get(term) ?? 0) + 1)
  const total = docs.length
  const candidates = docs.map(doc => {
    const matched = []
    let score = 0
    for (const term of queryTerms) {
      if (!doc.terms.has(term)) continue
      const idf = Math.log(1 + total / ((df.get(term) ?? 0) + 0.5))
      // Product/menu codes such as GL, AP, CLI are strong anchors in this repository's titles.
      score += (/^[a-z0-9]+$/.test(term) ? 1.2 : 1) * idf
      matched.push(term)
    }
    const coverage = matched.length / Math.max(1, queryTerms.size)
    return { ...doc, matched, score, coverage }
  })
  // A long request often mentions review, testing and delivery in passing. Three incidental
  // terms must not bind its acceptance scope. Filter before ranking so IDF cannot override this.
  const scored = candidates.filter(doc => doc.coverage >= 0.35 && (doc.matched.length >= 2
    || normalize(doc.title).trim() === doc.matched[0]))
    .sort((left, right) => right.score - left.score)
  const top = scored[0]
  if (!top) return { hits: [], queryTerms: [...queryTerms] }
  const picked = scored.filter((doc, index) => index === 0
    || (doc.score >= top.score * 0.65 && doc.matched.length >= 2))
  return {
    queryTerms: [...queryTerms],
    hits: picked.map(doc => ({
      uc: doc.uc, title: doc.title, score: Math.round(doc.score * 100) / 100, terms: doc.matched,
    })),
  }
}
