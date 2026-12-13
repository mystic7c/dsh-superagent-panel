/* Scenario choreography for the independent C1 prototype. */
const collaborationActors = [
  { id: 'coordinator', name: '协调', initials: '协', role: '派发与交接' },
  { id: 'implementer', name: '实施 Agent', initials: '实', role: '文档与修复' },
  { id: 'reviewer', name: '独立复核', initials: '核', role: '核对 AC 与候选' },
  { id: 'operator', name: '授权操作者', initials: '你', role: 'AC05 决定' },
];
const collaborationStages = [
  { id: 'ready', name: '待派发', hint: '保存输入与范围' },
  { id: 'working', name: '实施', hint: '改动与定向验证' },
  { id: 'review', name: '独立复核', hint: '候选与 AC 核对' },
  { id: 'blocked', name: '阻塞', hint: '保留材料，等待处理' },
  { id: 'acceptance', name: '等你验收', hint: '决定适用版本' },
  { id: 'complete', name: '已确认', hint: '决定与回执' },
];
const collaborationFrames = [
  { lane: 'ready', owner: 'coordinator', from: '协调', to: '实施 Agent',
    title: '把范围和完成条件一起交给实施', state: '待派发',
    detail: '同一工单携带契约 r2、五条 AC 与保存的任务输入，准备进入实施。',
    event: '协调已准备任务包', candidate: '等待冻结', ac: '等待候选', map: 0 },
  { lane: 'working', owner: 'implementer', from: '协调', to: '实施 Agent',
    title: '实施 Agent 接手，完善交付说明', state: '实施中',
    detail: '文档覆盖真实 PR、精确 head 与必需 CI，完成后交给独立复核核对。',
    event: '实施接收任务包，产出首轮文档', candidate: '90d4b34c…', ac: '首轮待核对', map: 1 },
  { lane: 'review', owner: 'reviewer', from: '实施 Agent', to: '独立复核',
    title: '交出候选与材料，复核 Agent 接棒', state: '复核中',
    detail: '复核围绕同一候选检查逐条 AC，输入、发现和返回意见均保留关联。',
    event: '实施 → 复核：提交首轮候选', candidate: '90d4b34c…', ac: '检查 AC01–04', map: 2 },
  { lane: 'blocked', owner: 'implementer', from: '独立复核', to: '实施 Agent',
    title: 'AC04 缺少限流说明，工单被挡住', state: '等待补证',
    detail: '首轮材料缺少查询限流时保持待核对的说明。复核把具体缺口交回实施，原候选与意见保留。',
    event: '复核 → 实施：AC04 缺口，等待修复', candidate: '90d4b34c…', ac: 'AC04 首轮失败', map: 2 },
  { lane: 'working', owner: 'implementer', from: '独立复核', to: '实施 Agent',
    title: '带着复核意见回到实施，补齐 AC04', state: '修复中',
    detail: '按缺口补齐限流说明并重新冻结候选。旧候选保留，新的材料回到独立复核。',
    event: '实施接收缺口，补齐后重新冻结', candidate: 'e8ce7f5f…', ac: 'AC04 待复验', map: 1 },
  { lane: 'review', owner: 'reviewer', from: '实施 Agent', to: '独立复核',
    title: '新候选回到复核，AC04 补齐', state: '复核通过',
    detail: '四条自动化 AC 有了对应证据。最终文档是否准确、范围是否适当，交给授权操作者决定。',
    event: '复核确认 AC01–04，准备人工验收', candidate: 'e8ce7f5f…', ac: '4 / 5 已有证据', map: 2 },
  { lane: 'acceptance', owner: 'operator', from: '独立复核', to: '授权操作者',
    title: '轮到你决定，查看 AC05 的候选和证据', state: '等待你',
    detail: '实施与复核材料已经交到你手里。打开 AC05，核对适用候选并写下验收理由。',
    event: '复核 → 你：AC05 待确认', candidate: 'e8ce7f5f…', ac: '4 / 5 已有证据', map: 3 },
  { lane: 'complete', owner: 'operator', from: '授权操作者', to: '决定回执',
    title: '决定已记录，工单完成这次验收', state: '已确认',
    detail: '本页模拟回执记录了理由、操作者与适用候选，AC05 收口，工作台待办同步更新。',
    event: '你已确认 AC05，模拟回执生成', candidate: 'e8ce7f5f…', ac: '5 / 5 已确认', map: 4 },
];
let collaborationFrame = 6;
let collaborationGrouping = 'stage';
let collaborationAnimations = [];
let collaborationInspectorTrigger = null;
let collaborationDoneSeen = false;

function collaborationMarkup() {
  return `<section class="flow collaboration" aria-label="协作链与工单流转">
    <div class="flow-top">
      <div><strong>智能体协作与任务流转</strong><div class="small">C1 真实材料 · 角色交接与时序为情境演示</div></div>
      <div class="flow-tools"><button data-motion="play">播放过程</button><button data-motion="next">下一步</button><button data-motion="restart">重放</button></div>
    </div>
    <div class="agent-chain" aria-label="协作链">
      ${collaborationActors.map((actor, index) => `<button class="agent-node" data-collab-actor="${actor.id}"><span class="agent-avatar">${actor.initials}</span><span><strong>${actor.name}</strong><small class="agent-role">${actor.role}</small><small class="agent-presence">待命</small></span></button>${index < 3 ? `<div class="handoff-link" data-link="${index}" aria-hidden="true"><span></span><i></i></div>` : ''}`).join('')}
    </div>
    <div class="handoff-message" role="status"><span class="handoff-route"></span><span class="handoff-copy"></span><button class="handoff-block-action" data-collab="inspect" hidden>处理阻塞</button></div>
    <div class="work-board-head"><div><strong>状态泳道</strong><span class="small muted">同一工单随交接移动</span></div><div class="board-group" role="group" aria-label="泳道分组"><button data-collab-group="stage">按阶段</button><button data-collab-group="actor">按成员</button></div></div>
    <div class="work-board-scroll" tabindex="0" aria-label="任务泳道，可横向滚动"><div class="work-board"></div></div>
    <div class="collaboration-bottom"><div class="collaboration-context"><strong class="collaboration-title"></strong><p class="collaboration-detail"></p><div class="collaboration-actions"></div></div><div class="handoff-events" aria-label="交接记录"></div></div>
    <div class="flow-foot"><span class="collaboration-progress"></span><span>可暂停、单步；遇到阻塞先处理缺口。</span></div>
  </section>`;
}

function collaborationColumns() {
  return collaborationGrouping === 'stage'
    ? collaborationStages
    : collaborationActors.map(actor => ({ id: actor.id, name: actor.name, hint: actor.role }));
}

function collaborationCardContents(frame) {
  return `
    <span class="ticket-top"><span class="mono">tkt_8bf445…</span><span class="ticket-avatar">${collaborationActors.find(actor => actor.id === frame.owner).initials}</span></span>
    <strong>GitHub 交付状态说明</strong><span class="ticket-tags"><span>契约 r2</span><span>AC01–05</span></span>
    <span class="ticket-state">${frame.state}</span><span class="ticket-version mono">${frame.candidate}</span>
    <span class="ticket-bottom">${frame.ac}</span>`;
}

function collaborationSync() {
  const root = document.querySelector('.collaboration');
  if (!root) return;
  if (done && !collaborationDoneSeen) collaborationFrame = 7;
  collaborationDoneSeen = done;
  if (!done && collaborationFrame > 6) collaborationFrame = 6;
  const frame = collaborationFrames[collaborationFrame];
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  const oldCard = root.querySelector('.work-ticket');
  const oldRect = oldCard?.getBoundingClientRect();
  const previousColumn = oldCard?.parentElement?.dataset.column;
  const currentColumn = collaborationGrouping === 'stage' ? frame.lane : frame.owner;
  const board = root.querySelector('.work-board');
  const columns = collaborationColumns();
  const columnKey = collaborationGrouping;
  if (board.dataset.group !== columnKey) {
    board.dataset.group = columnKey;
    board.style.setProperty('--columns', columns.length);
    board.innerHTML = columns.map(column => `<section class="work-lane" data-lane="${column.id}"><div class="work-lane-title"><strong>${column.name}</strong><span class="lane-total">0</span></div><p class="lane-subtitle">${column.hint}</p><div class="work-lane-body" data-column="${column.id}"></div><div class="lane-artifact">${collaborationGrouping === 'stage' ? '阶段产物' : '当前责任'}</div></section>`).join('');
  }
  root.querySelectorAll('.work-lane').forEach(lane => {
    const active = lane.dataset.lane === currentColumn;
    lane.classList.toggle('active', active);
    lane.classList.toggle('blocked', active && frame.lane === 'blocked');
    lane.classList.toggle('complete', active && frame.lane === 'complete');
    lane.querySelector('.lane-total').textContent = active ? '1' : '0';
    lane.querySelector('.lane-artifact').textContent = active ? frame.ac : (collaborationGrouping === 'stage' ? '等待交接' : '当前待命');
  });
  let card = root.querySelector('.work-ticket');
  if (!card) {
    card = document.createElement('button');
    card.type = 'button';
    card.className = 'work-ticket';
    card.dataset.collabTicket = 'main';
    card.setAttribute('aria-label', '查看工单 tkt_8bf445bf938d4ea4');
  }
  const cardHolder = root.querySelector(`[data-column="${currentColumn}"]`);
  cardHolder.append(card);
  card.innerHTML = collaborationCardContents(frame);
  card.classList.toggle('is-blocked', frame.lane === 'blocked');
  card.classList.toggle('is-complete', frame.lane === 'complete');
  collaborationAnimations.forEach(animation => animation.cancel());
  collaborationAnimations = [];
  if (oldRect && previousColumn !== currentColumn && !reduced && typeof card.animate === 'function') {
    const nextRect = card.getBoundingClientRect();
    collaborationAnimations.push(card.animate([
      { transform: `translate(${oldRect.left - nextRect.left}px, ${oldRect.top - nextRect.top}px)`, background: '#e9f0ff', boxShadow: '0 9px 24px #263a6025' },
      { transform: 'translate(0, 0)', background: frame.lane === 'blocked' ? '#fff7e9' : '#f7f8fa', boxShadow: '0 0 0 #263a6000' },
    ], { duration: 650, easing: 'cubic-bezier(.16,1,.3,1)' }));
  }
  const boardScroll = root.querySelector('.work-board-scroll');
  if (boardScroll.scrollWidth > boardScroll.clientWidth) {
    const lane = cardHolder.parentElement;
    boardScroll.scrollTo({ left: Math.max(0, lane.offsetLeft - board.offsetLeft - 24), behavior: reduced ? 'instant' : 'smooth' });
  }
  root.querySelectorAll('.agent-node').forEach(node => {
    const active = node.dataset.collabActor === frame.owner;
    node.classList.toggle('active', active);
    node.classList.toggle('blocked', active && frame.lane === 'blocked');
    node.querySelector('.agent-presence').textContent = active ? frame.state : '待命';
    node.setAttribute('aria-pressed', String(active));
  });
  const activeLink = [0, 0, 1, 1, 1, 1, 2, 2][collaborationFrame];
  root.querySelectorAll('.handoff-link').forEach((link, index) => {
    link.classList.toggle('active', index === activeLink);
    link.classList.toggle('backward', index === activeLink && (collaborationFrame === 3 || collaborationFrame === 4));
    link.classList.toggle('moving', demoPlaying);
  });
  root.classList.toggle('is-blocked', frame.lane === 'blocked');
  root.classList.toggle('is-playing', demoPlaying);
  root.querySelector('.handoff-route').textContent = `${frame.from} → ${frame.to}`;
  root.querySelector('.handoff-copy').textContent = frame.event;
  root.querySelector('.handoff-block-action').hidden = frame.lane !== 'blocked';
  root.querySelector('.collaboration-title').textContent = frame.title;
  root.querySelector('.collaboration-detail').textContent = frame.detail;
  root.querySelector('.collaboration-progress').textContent = `演示 ${collaborationFrame + 1} / ${done ? '8' : '7'} · ${frame.state}`;
  root.querySelector('[data-motion="play"]').textContent = demoPlaying ? '暂停' : collaborationFrame === 3 ? '等待处理阻塞' : '播放过程';
  root.querySelector('[data-motion="play"]').disabled = collaborationFrame === 3;
  root.querySelector('[data-motion="next"]').disabled = collaborationFrame === 3 || collaborationFrame >= (done ? 7 : 6);
  root.querySelectorAll('[data-collab-group]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.collabGroup === collaborationGrouping)));
  root.querySelector('.collaboration-actions').innerHTML = collaborationFrame === 3
    ? '<button class="primary" data-collab="resolve">模拟补齐 AC04，继续交接</button><button data-collab="inspect">查看阻塞依据</button>'
    : collaborationFrame === 6
      ? '<button class="primary" data-act="review">打开 AC05 验收</button><button data-collab="inspect">查看交接材料</button>'
      : collaborationFrame === 7
        ? '<button class="primary" data-act="receipt">查看决定回执</button>'
        : '<button data-collab="inspect">打开工单与交接材料</button>';
  root.querySelector('.handoff-events').innerHTML = collaborationFrames.slice(Math.max(0, collaborationFrame - 2), collaborationFrame + 1).reverse().map((item, index) => `<div class="handoff-event ${index === 0 ? 'latest' : ''}"><span class="event-dot"></span><span>${item.event}</span></div>`).join('');
}

function collaborationSchedule() {
  clearTimeout(demoTimer);
  demoTimer = setTimeout(() => {
    if (document.hidden || !document.querySelector('.collaboration')) { stopDemo(); return; }
    collaborationFrame = Math.min(collaborationFrame + 1, done ? 7 : 6);
    if (collaborationFrame === 3 || collaborationFrame >= (done ? 7 : 6)) stopDemo();
    syncFlow();
    if (collaborationFrame === 3) toast('复核发现 AC04 缺口。工单已暂停，等待你模拟补齐。');
    if (demoPlaying) collaborationSchedule();
  }, 2300);
}

function collaborationPlayback(action) {
  if (action === 'play' && demoPlaying) stopDemo();
  else if (action === 'next') {
    stopDemo();
    if (collaborationFrame !== 3) collaborationFrame = Math.min(collaborationFrame + 1, done ? 7 : 6);
  } else if (collaborationFrame !== 3 || action === 'restart') {
    stopDemo();
    if (action === 'restart' || collaborationFrame >= (done ? 7 : 6)) collaborationFrame = 0;
    demoPlaying = true;
    collaborationSchedule();
  }
  syncFlow();
}

function collaborationInspect(actorId) {
  stopDemo();
  syncFlow();
  collaborationInspectorTrigger = document.activeElement;
  document.querySelector('#collaboration-inspector')?.remove();
  const frame = collaborationFrames[collaborationFrame];
  const actor = collaborationActors.find(item => item.id === (actorId ?? frame.owner));
  const dialog = document.createElement('dialog');
  dialog.id = 'collaboration-inspector';
  dialog.className = 'collaboration-inspector';
  dialog.setAttribute('aria-labelledby', 'inspector-title');
  dialog.innerHTML = `<div class="inspector-heading"><h2 id="inspector-title">${actorId ? actor.name : '工单交接'}</h2><button data-collab="close" aria-label="关闭详情">关闭</button></div>
    <div class="inspector-body"><p class="small muted">角色与时序为情境演示 · C1 真实材料</p><span class="status">${frame.state}</span><h2>${frame.title}</h2><p>${frame.detail}</p>
    <dl class="kv"><dt>工单</dt><dd class="mono">tkt_8bf445bf938d4ea4</dd><dt>当前责任</dt><dd>${collaborationActors.find(item => item.id === frame.owner).name}</dd><dt>交接方向</dt><dd>${frame.from} → ${frame.to}</dd><dt>候选提交</dt><dd class="mono">${frame.candidate}</dd><dt>验收进展</dt><dd>${frame.ac}</dd></dl>
    <h3>交接材料</h3><ul><li>契约 r2 与五条 AC 的真实规格。</li><li>首轮文档差异与最终 C1 验收记录。</li><li>原 Run、接手与重试的关联。</li></ul>
    ${frame.lane === 'blocked' ? '<div class="notice"><strong>AC04 缺口</strong><p>查询限流时须保留 PR 编号和 head，恢复认证查询后重新核对。首轮候选缺少这段说明。</p></div>' : ''}
    <div class="actions"><button data-collab="evidence" class="primary">查看候选与证据</button><button data-collab="runs">查看真实运行链</button>${frame.lane === 'blocked' ? '<button data-collab="resolve">模拟补齐 AC04</button>' : ''}</div></div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog) collaborationCloseInspector(); });
  dialog.addEventListener('close', () => collaborationInspectorTrigger?.focus());
  document.body.append(dialog);
  dialog.showModal();
}

function collaborationCloseInspector() {
  document.querySelector('#collaboration-inspector')?.close();
}

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  if (button.dataset.collabGroup) {
    stopDemo();
    collaborationGrouping = button.dataset.collabGroup;
    syncFlow();
  } else if (button.dataset.collabActor || button.dataset.collabTicket) {
    collaborationInspect(button.dataset.collabActor);
  } else if (button.dataset.collab === 'inspect') collaborationInspect();
  else if (button.dataset.collab === 'close') collaborationCloseInspector();
  else if (button.dataset.collab === 'resolve') {
    collaborationCloseInspector();
    collaborationFrame = 4;
    demoPlaying = true;
    syncFlow();
    collaborationSchedule();
    toast('补证情境已继续：工单交回实施，完成后重新复核。');
  } else if (button.dataset.collab === 'evidence' || button.dataset.collab === 'runs') {
    collaborationCloseInspector();
    tab = button.dataset.collab === 'runs' ? 'runs' : 'evidence';
    go('review');
  }
});
