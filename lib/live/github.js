/**
 * GitHub pull-request client (AC-05).
 *
 * The push bridge only produces a `/pull/new/` creation link, which is not proof that a PR exists. This client asks
 * the GitHub REST API which PR (if any) already uses the feature branch, so the panel can move from "pushed" to a
 * confirmed PR number. The one write is `mergePullRequest`: when the operator turns on `executor.allowMerge` the
 * unattended path merges a PR whose required checks are green at exactly the head it verified.
 */
const API_BASE = 'https://api.github.com'

/** A repository whose remote/base URL is github.com; that host ignores GitLab push options and has no MR API. */
export function isGithubRepo(repo) {
  return /github\.com/i.test(String(repo?.gitlab?.baseUrl ?? repo?.repo ?? ''))
}

/** Map a REST pull object onto the small `{ iid, state, webUrl, sha, targetBranch }` shape the panel already uses. */
export function mapGithubPull(pull) {
  if (!pull || typeof pull !== 'object') return undefined
  const number = Number(pull.number)
  if (!Number.isFinite(number) || number <= 0) return undefined
  return {
    iid: number,
    webUrl: pull.html_url,
    state: pull.merged_at ? 'merged' : pull.state === 'closed' ? 'closed' : 'opened',
    sha: pull.head?.sha,
    // AC-017：pr-ready 要核对 PR 的当前身份，源分支/目标分支/head 都必须来自这次读取。
    sourceBranch: pull.head?.ref,
    targetBranch: pull.base?.ref,
    title: pull.title,
    draft: pull.draft === true,
    mergeCommitSha: pull.merge_commit_sha ?? undefined,
  }
}

/**
 * `createGithubClient({ repo: 'owner/name', token, fetchImpl, apiBase })`.
 * A token is optional for public repositories; it is sent only when configured and never logged.
 */
export function createGithubClient(options = /** @type {Record<string, any>} */ ({})) {
  const { repo, token, fetchImpl, apiBase = API_BASE } = options
  if (typeof repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error('github repo must be owner/name')
  const fetchFn = fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') throw new Error('fetch is unavailable')
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const retryOptions = options.retry && typeof options.retry === 'object' ? options.retry : {}
  const attempts = Number.isFinite(retryOptions.attempts) && retryOptions.attempts > 0
    ? Math.floor(retryOptions.attempts)
    : 3
  const baseDelayMs = Number.isFinite(retryOptions.baseDelayMs) && retryOptions.baseDelayMs >= 0
    ? Math.floor(retryOptions.baseDelayMs)
    : 500
  // Every call here is a read (pull requests are never written), so a 429/5xx or a dropped socket is safe to retry;
  // failing the whole run on one bad minute meant a red Ticket for a pipeline that was fine.
  const request = async (path, init = {}) => {
    const method = init.method ?? 'GET'
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-superagent-panel' }
    if (token) headers.authorization = `Bearer ${token}`
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    let lastError
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const last = attempt >= attempts
      let response
      try {
        response = await fetchFn(`${apiBase}${path}`, { ...(method !== 'GET' ? { method } : {}), headers,
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          signal: AbortSignal.timeout(20_000) })
      } catch (error) {
        lastError = error
        if (last) throw error
        await sleep(baseDelayMs * 2 ** (attempt - 1))
        continue
      }
      if (response.ok) {
        if (typeof response.text !== 'function' && typeof response.json === 'function') return response.json()
        // A stalled body read is an error, not an empty 200 (callers read "no JSON" as "not found").
        const text = typeof response.text === 'function' ? await response.text() : ''
        if (!text) return null
        try {
          return JSON.parse(text)
        } catch {
          const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase()
          if (contentType.includes('text/html') || /^\s*</.test(text)) {
            throw new Error('GitHub returned an HTML page instead of JSON (the token or SSO session has probably expired); sign in again')
          }
          throw new Error('GitHub returned an invalid JSON response')
        }
      }
      const body = typeof response.text === 'function' ? await response.text() : ''
      const retryable = response.status === 429 || response.status >= 500
      if (!retryable || last) {
        throw new Error(`GitHub ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`)
      }
      const retryAfter = Number(response.headers?.get?.('retry-after'))
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 5_000)
        : baseDelayMs * 2 ** (attempt - 1))
    }
    throw lastError ?? new Error('GitHub request failed')
  }
  return {
    /** Newest first; `head` filters by branch, `state` is open/closed/all (GitHub exposes merged under closed). */
    async listPullRequests({ sourceBranch, state = 'all' } = /** @type {Record<string, any>} */ ({})) {
      if (typeof sourceBranch !== 'string' || !sourceBranch) return []
      const [owner] = repo.split('/')
      const query = new URLSearchParams({ head: `${owner}:${sourceBranch}`, state: String(state), per_page: '20',
        sort: 'created', direction: 'desc' })
      const pulls = await request(`/repos/${repo}/pulls?${query}`)
      return Array.isArray(pulls) ? pulls.map(mapGithubPull).filter(Boolean) : []
    },
    async getPullRequest(number) {
      const id = Number(number)
      if (!Number.isFinite(id) || id <= 0) return undefined
      return mapGithubPull(await request(`/repos/${repo}/pulls/${id}`))
    },
    /**
     * Open the PR for a just-pushed branch. The caller looks the branch up first and treats a 422 ("A pull request
     * already exists") as adoptable, so a lost response or a concurrent create can never produce a second PR.
     */
    async createPullRequest({ title, head, base, body } = /** @type {Record<string, any>} */ ({})) {
      if (typeof head !== 'string' || !head) throw new Error('pull request head branch is required')
      if (typeof base !== 'string' || !base) throw new Error('pull request base branch is required')
      const pull = await request(`/repos/${repo}/pulls`, { method: 'POST', body: {
        title: String(title ?? head), head, base, ...(body ? { body: String(body) } : {}) } })
      return mapGithubPull(pull)
    },
    /**
     * Merge the PR at exactly `sha` (GitHub refuses a merge whose head moved, which keeps the verified commit the one
     * that lands). A merged-in-the-meantime PR answers 405, which surfaces as a throw so the caller waits instead of
     * pretending it merged this attempt.
     */
    async mergePullRequest(number, { sha, mergeMethod = 'merge' } = /** @type {Record<string, any>} */ ({})) {
      const id = Number(number)
      if (!Number.isFinite(id) || id <= 0) throw new Error('pull request number is required')
      const body = { merge_method: mergeMethod }
      if (sha) body.sha = String(sha)
      const merged = await request(`/repos/${repo}/pulls/${id}/merge`, { method: 'PUT', body })
      return {
        merged: merged?.merged === true || merged?.state === 'MERGED' || merged?.state === 'merged',
        sha: merged?.sha ?? sha,
        message: merged?.message,
      }
    },
    /**
     * Check runs for one commit (T05/AC-017). The page walk is explicit: a partial list is reported as incomplete so
     * the caller can refuse to treat "everything I saw passed" as "the required checks passed".
     */
    async listCheckRuns(ref, { perPage = 100 } = {}) {
      if (typeof ref !== 'string' || !/^[0-9a-f]{7,64}$/i.test(ref)) return { runs: [], totalCount: 0, complete: false, error: 'commit ref missing' }
      const size = Math.max(1, Math.min(100, Number(perPage) || 100))
      const runs = []
      let totalCount = 0
      for (let page = 1; page <= 50; page += 1) {
        const body = await request(`/repos/${repo}/commits/${ref}/check-runs?per_page=${size}&page=${page}`)
        if (!body || typeof body !== 'object') return { runs, totalCount, complete: false, error: 'check runs unreadable' }
        totalCount = Number(body.total_count) || totalCount
        const batch = Array.isArray(body.check_runs) ? body.check_runs : []
        for (const run of batch) {
          runs.push({ kind: 'check-run', name: String(run?.name ?? ''), status: String(run?.status ?? ''),
            conclusion: run?.conclusion ? String(run.conclusion) : null, url: run?.html_url })
        }
        if (batch.length < size || runs.length >= totalCount) break
      }
      return { runs, totalCount, complete: runs.length >= totalCount }
    },
    /** Legacy commit statuses (contexts), especially the ones that predate checks. */
    async getCombinedStatus(ref) {
      if (typeof ref !== 'string' || !/^[0-9a-f]{7,64}$/i.test(ref)) return { statuses: [], state: 'unknown' }
      const body = await request(`/repos/${repo}/commits/${ref}/status`)
      return { state: String(body?.state ?? 'unknown'),
        statuses: (Array.isArray(body?.statuses) ? body.statuses : []).map(entry => ({ kind: 'status',
          name: String(entry?.context ?? ''), state: String(entry?.state ?? '') })) }
    },
  }
}
