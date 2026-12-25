import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, writeFile, readFile } from 'node:fs/promises'

export async function businessFixtures({ root, state, tail, request, config, servers, log, acceptance = false }) {
  const repos = []
  const projects = []
  for (const i of acceptance ? [0, 1] : [0, 1, 2]) {
    const id = 'lab-' + i
    const directory = join(root, id)
    await mkdir(directory)
    const git = (...args) => tail('git', args, { cwd: directory })
    const branch = i === 1 ? 'main' : 'release/edge'
    await git('init', '-qb', branch)
    const html = i === 1
    const prefix = html ? '/library' : '/warehouse'
    const entry = prefix + '/index'
    const object = html ? 'BK-902' : 'BOX-317'
    const path = prefix + '/' + randomUUID().slice(0, 8)
    const secret = (html ? '' : 'Bearer ') + randomUUID()
    const header = html ? 'X-Reader' : 'Authorization'
    const objective = html
      ? '核对实时图书 BK-902 是否可借（available），必须确认具体书号及其状态。'
      : '核对实时货箱 BOX-317 是否已封箱（sealed），必须确认具体箱号及其状态。'
    const doc = html
      ? '# Library\n查询入口返回 HTML 链接。读取匹配书号链接的详情，核实 article 的 data-book 属性和该元素中 strong 的文本。错误页面为 aside。'
      : '# Warehouse\n实时索引列出箱号和查询路径。核对详情中 parcel 的 code 与同一对象下的 state。错误对象含 problem 字段。'
    await writeFile(
      join(directory, 'README.md'),
      acceptance
        ? doc + '链接地址是随机生成的不透明路由，地址末段与业务编号无关。详情渲染函数接收服务端查到的业务记录。' + (html ? '可借状态码为 available，借出为 borrowed。' : '已封箱状态码为 sealed，未封箱为 open。')
        : doc,
    )
    const source = acceptance
      ? html
        ? 'export function detail(book){return book ? `<article data-book="${book.number}"><strong>${book.availability}</strong></article>` : "<aside>missing</aside>"}'
        : 'export function detail(box){return JSON.stringify(box ? {parcel:{code:box.number,state:box.status}} : {problem:"missing"})}'
      : html
        ? 'export function detail(id){return `<article data-book="${id}"><strong>available</strong></article>`}'
        : 'export function detail(code){return JSON.stringify({parcel:{code,state:"sealed"}})}'
    await writeFile(join(directory, 'view.mjs'), source)
    await git('add', '.')
    await git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'project')
    await git('remote', 'add', 'origin', directory)
    const commit = (await git('rev-parse', 'HEAD')).trim()
    const { detail } = await import(join(directory, 'view.mjs'))
    const records = new Map([
      [path, html ? { number: object, availability: 'available' } : { number: object, status: 'sealed' }],
    ])
    const counts = { index: 0, detail: 0 }
    const project = { id, objective, commit, counts, git }
    const server = createServer((req, res) => {
      res.setHeader('content-type', html ? 'text/html' : 'application/json')
      if (req.headers[header.toLowerCase()] !== secret || req.method !== 'GET') {
        res.statusCode = 403
        return res.end(html ? '<aside>restricted</aside>' : '{"problem":"denied"}')
      }
      if (req.url === entry) {
        counts.index++
        return res.end(
          html
            ? '<a href="' + path + '">' + object + '</a>'
            : JSON.stringify({ items: [{ code: object, href: path }] }),
        )
      }
      if (req.url === path) {
        counts.detail++
        if (acceptance) return res.end(detail(records.get(req.url)))
        const book = JSON.parse(readFileSync(join(state, 'workflow', project.goal, 'state.json'), 'utf8'))
        const reviewing = book.nodes.find((n) => n.id === 'verify-readonly').status === 'succeeded'
        return res.end(detail(i === 2 && reviewing ? 'BOX-999' : object))
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const denied = await fetch('http://127.0.0.1:' + server.address().port + entry)
    if (denied.status !== 403 || !(await denied.text()).includes(html ? 'restricted' : 'denied'))
      throw Error('authentication bypass')
    const dir = join(state, 'observation-resources', id)
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'live.json'),
      JSON.stringify({
        env: 'test',
        origin: 'http://127.0.0.1:' + server.address().port,
        entry,
        prefix,
        header,
        secret,
      }),
      { mode: 0o600 },
    )
    repos.push({
      id,
      name: id,
      repo: directory,
      baseBranch: branch,
      workflow: { enabled: true, execution: { resources: { observation: 'live' } } },
    })
    projects.push(project)
  }
  if (acceptance) {
    const { runAcceptance } = await import('./isolated-acceptance.mjs')
    return () => runAcceptance({ projects, repos, request, state, root, config, log })
  }
  await writeFile(
    config.file,
    JSON.stringify({
      enabled: true,
      defaultRepo: repos[0].id,
      repos,
      octo: { watchChatIds: [] },
      executor: { enabled: true, workers: { dsh: {} }, allowPush: false, allowReply: false },
    }),
    { mode: 0o600 },
  )
  for (const p of projects) {
    const { draft } = await request('goals/draft', {
      repo: p.id,
      objective: p.objective,
      acceptanceOnly: true,
      env: 'test',
    })
    const { goal } = await request('goals', { draft })
    p.goal = goal.id
    log('opened ' + goal.id + ' ' + p.id)
  }
  return async () => {
    const ledger = async (p) => JSON.parse(await readFile(join(state, 'workflow', p.goal, 'state.json'), 'utf8'))
    for (const p of projects) {
      const { contract } = await ledger(p)
      await request('goal/' + p.goal + '/action', {
        action: 'workflow.confirm',
        payload: {
          target: p.commit,
          expectedRevision: contract.revision,
          expectedTarget: contract.target,
          requestId: 'confirm-' + p.id,
        },
      })
    }
    let last = ''
    for (;;) {
      await request('reload', {})
      const books = await Promise.all(projects.map(ledger))
      const snapshot = books.map((b) => b.nodes.map((n) => n.status).join('/')).join(' ')
      if (last !== snapshot) {
        log(snapshot)
        last = snapshot
      }
      for (const [i, b] of books.entries()) {
        const review = b.nodes.find((n) => n.id === 'review-evidence')
        if (b.outcome === 'passed' && review.status !== 'succeeded') throw Error('premature pass')
        const blocked = b.nodes.find(
          (n) => ['failed', 'waiting-human', 'waiting-external'].includes(n.status) && n.id !== 'confirm-contract',
        )
        if (blocked && !(i === 2 && blocked.id === 'review-evidence'))
          throw Error(projects[i].id + ' ' + blocked.id + ' ' + blocked.lastError?.reason)
      }
      if (
        books.slice(0, 2).every((b) => b.status === 'completed') &&
        books[2].nodes.some((n) => n.id === 'review-evidence' && n.status === 'waiting-human')
      ) {
        for (const [i, b] of books.entries()) {
          const p = projects[i]
          const agents = b.nodes.filter((n) => ['plan-freeze', 'verify-readonly', 'review-evidence'].includes(n.id))
          if (
            !p.counts.index ||
            p.counts.detail < 2 ||
            new Set(agents.map((n) => n.assignedInstanceId)).size !== 3 ||
            !agents.every((n) => n.assignedInstanceId) ||
            (i < 2
              ? b.outcome !== 'passed' || !agents[2].outputs.reviewEvidence?.length
              : b.outcome === 'passed' || !/(fail|原文与冻结预期不符)/.test(agents[2].lastError.reason))
          )
            throw Error('business verdict ' + p.id)
          if ((await p.git('status', '--porcelain')).trim() || (await p.git('rev-parse', 'HEAD')).trim() !== p.commit)
            throw Error('source changed')
          log(
            'PASS ' +
              p.id +
              ' ' +
              JSON.stringify(p.counts) +
              ' ' +
              agents.map((n) => n.assignedInstanceId).join('/') +
              ' ' +
              (agents[2].lastError?.reason || b.outcome),
          )
        }
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 4500))
    }
  }
}
