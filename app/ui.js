'use strict';
let localEndpoint = 'ws://127.0.0.1:8788/pair';
const group = new Group(update);
let scheduled = false;
let previousEdge;
let loading = false;
let folder = '';
let hadOffers = false;
let myName = '';
let view = 'share';
let lastToast = '';
let toastTimer;
let savedKey = '';
let dismissedSaved = '';

function update() {
  if (scheduled) return;
  scheduled = true;
  // Continue updating the edge target and incoming state while the main window is minimized.
  queueMicrotask(() => { scheduled = false; render(); });
}

function notify(message) {
  group.message = message;
  update();
}

const labels = { offered: 'Waiting for approval', preparing: 'Preparing', sending: 'Sending',
  receiving: 'Receiving', verifying: 'Verifying' };

function options(control, entries, active) {
  const fingerprint = JSON.stringify(entries);
  if (control.dataset.entries !== fingerprint) {
    control.replaceChildren(...entries.map(([id, text]) => new Option(text, id)));
    control.dataset.entries = fingerprint;
  }
  if (active && control.value !== active) control.value = active;
}

function percent(record) {
  return record?.size ? Math.min(100, Math.round(record.progress / record.size * 100)) : 0;
}

function outgoing(link) {
  const record = link?.tx;
  const done = !record && group.lastSent;
  const shown = record || done;
  $('outgoingCard').classList.toggle('active', Boolean(record));
  $('outgoingCard').classList.toggle('done', Boolean(done));
  $('txText').hidden = Boolean(shown);
  $('txText').textContent = record
    ? `${record.name} · ${readableSize(record.size)} · To ${link.name} · ${labels[record.phase]}`
    : 'Nothing sent yet.';
  $('txFile').hidden = !shown;
  if (shown) {
    $('txName').textContent = shown.name;
    $('txName').title = shown.name;
    $('txMeta').textContent = record ? `To ${link.name} · ${readableSize(record.size)}`
      : `Delivered to ${done.to} · ${readableSize(done.size)} · ${relativeTime(done.at)}`;
  }
  showThumbnail($('txImage'), $('txType'), shown || null, 'preview');
  const phase = record ? labels[record.phase] : done ? 'Delivered' : '';
  $('txPhase').hidden = !phase;
  $('txPhase').textContent = phase;
  $('txPhase').dataset.tone = done ? 'ok' : record?.phase === 'offered' ? 'wait' : 'live';
  const moving = record && ['sending', 'verifying'].includes(record.phase);
  $('txMeter').hidden = !moving;
  $('txProgress').value = percent(record);
  $('txPercent').textContent = `${percent(record)}%`;
  $('cancelTx').hidden = !record || record.phase === 'verifying';
}

function incoming(link) {
  const record = link?.rx;
  const offered = record?.phase === 'offered';
  $('rxText').hidden = Boolean(record);
  $('rxText').textContent = record ? `${record.name} · From ${link.name}` : 'Offers from your group appear here.';
  $('rxPreview').hidden = !record;
  $('rxFilename').textContent = record?.name || '';
  $('rxFilename').title = record?.name || '';
  $('rxSender').textContent = record ? `From ${link.name} · ${readableSize(record.size)}` : '';
  showThumbnail($('rxImage'), $('rxType'), record);
  const phase = record ? (offered ? 'Waiting for you' : labels[record.phase]) : '';
  $('rxPhase').hidden = !phase;
  $('rxPhase').textContent = phase;
  $('rxPhase').dataset.tone = offered ? 'wait' : 'live';
  $('rxMeter').hidden = !record || offered || record.phase === 'preparing';
  $('rxProgress').value = percent(record);
  $('rxPercent').textContent = `${percent(record)}%`;
  $('accept').hidden = !offered;
  $('accept').disabled = Boolean(group.receiving);
  $('cancelRx').hidden = !record || record.phase === 'verifying';
  $('cancelRx').textContent = offered ? 'Decline' : 'Cancel';
  $('incomingCard').classList.toggle('has-offer', offered);
  $('incomingCard').classList.toggle('active', Boolean(record) && !offered);
}

const STATE_TEXT = { ready: 'Verified', verify: 'Check code', connecting: 'Connecting…' };

function renderMembers() {
  const inRoom = group.state === 'room';
  const people = [...group.links.values()].filter((link) => link.name && link.state !== 'idle');
  const active = group.active;
  const selected = group.selected;
  options($('recipient'), active.map((link) => [link.id, link.name]), selected?.id);
  $('membersEmpty').hidden = inRoom;
  const box = $('members');
  box.hidden = !inRoom;
  const fingerprint = JSON.stringify([inRoom, myName, people.map((link) => [link.id, link.name, link.state]), selected?.id]);
  if (box.dataset.fingerprint === fingerprint) return;
  box.dataset.fingerprint = fingerprint;
  if (!inRoom) { box.replaceChildren(); return; }
  const row = (tag, name, state, label) => {
    const item = document.createElement(tag);
    item.className = 'member';
    item.dataset.state = state;
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    paintAvatar(avatar, name);
    const text = document.createElement('span');
    text.className = 'member-name';
    text.textContent = name;
    const note = document.createElement('span');
    note.className = 'member-state';
    note.textContent = label;
    item.append(avatar, text, note);
    return item;
  };
  const self = row('div', myName || 'You', 'self', 'You');
  const rows = people.map((link) => {
    if (link.state !== 'ready') {
      const item = row(link.state === 'verify' ? 'button' : 'div', link.name, link.state, STATE_TEXT[link.state] || '');
      if (link.state === 'verify') item.onclick = () => { group.verifyId = link.id; showView('share'); };
      return item;
    }
    const checked = link.id === selected?.id;
    const item = row('button', link.name, 'ready', checked ? 'Sending to' : 'Verified');
    item.setAttribute('role', 'radio');
    item.setAttribute('aria-checked', String(checked));
    item.tabIndex = checked ? 0 : -1;
    item.onclick = () => { group.target = link.id; update(); };
    item.onkeydown = (event) => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const index = active.findIndex((entry) => entry.id === link.id);
      group.target = active[(index + (event.key === 'ArrowUp' ? -1 : 1) + active.length) % active.length].id;
      update();
      requestAnimationFrame(() => box.querySelector('[aria-checked="true"]')?.focus());
    };
    return item;
  });
  box.replaceChildren(self, ...rows);
}

function renderVerify(pending) {
  $('verify').hidden = !pending;
  if (!pending) return;
  const code = pending.verification || '';
  $('verifyName').textContent = pending.name || '';
  $('verifyNameShort').textContent = pending.name || '';
  $('verifyNameInline').textContent = pending.name || '';
  paintAvatar($('verifyAvatar'), pending.name);
  $('verifyFirst').textContent = code.slice(0, 4);
  $('verifyLast').textContent = code.slice(4);
  const glyphs = glyphsFor(code);
  const glyphKey = glyphs.map((g) => g[1]).join();
  if ($('verifyGlyphs').dataset.key !== glyphKey) {
    $('verifyGlyphs').dataset.key = glyphKey;
    $('verifyGlyphs').replaceChildren(...glyphs.map(([emoji, word]) => {
      const item = document.createElement('li');
      item.className = 'glyph';
      const icon = document.createElement('i');
      icon.textContent = emoji;
      const label = document.createElement('b');
      label.textContent = word;
      item.append(icon, label);
      return item;
    }));
  }
  const checks = group.checks;
  $('verifySelect').hidden = checks.length < 2;
  options($('verifySelect'), checks.map((link) => [link.id, link.name]), pending.id);
  const tabsKey = JSON.stringify([checks.map((link) => [link.id, link.name, Boolean(link.confirmed)]), pending.id]);
  if ($('verifyTabs').dataset.key !== tabsKey) {
    $('verifyTabs').dataset.key = tabsKey;
    $('verifyTabs').hidden = checks.length < 2;
    $('verifyTabs').replaceChildren(...checks.map((link) => {
      const tab = document.createElement('button');
      tab.className = 'verify-tab';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(link.id === pending.id));
      const avatar = document.createElement('span');
      avatar.className = 'avatar xs';
      paintAvatar(avatar, link.name);
      const name = document.createElement('span');
      name.textContent = link.name;
      tab.append(avatar, name);
      if (link.confirmed) tab.classList.add('confirmed');
      tab.onclick = () => { group.verifyId = link.id; update(); };
      return tab;
    }));
  }
  const waiting = Boolean(pending.confirmed);
  $('verify').classList.toggle('confirmed', waiting);
  $('confirm').disabled = waiting;
  $('confirmLabel').textContent = waiting ? `Waiting for ${pending.name}…` : 'Codes match';
  $('verifyWait').hidden = !waiting;
  $('verifyWaitText').textContent = `You confirmed. ${pending.name} needs to confirm on their screen too.`;
}

function renderInvite() {
  const code = group.code || '';
  $('showCode').hidden = !code;
  $('roomCode').textContent = code;
  if ($('roomDigits').dataset.code !== code) {
    $('roomDigits').dataset.code = code;
    $('roomDigits').replaceChildren(...[...code].map((digit, index) => {
      const cell = document.createElement('span');
      cell.textContent = digit;
      if (index === 3) cell.classList.add('gap');
      return cell;
    }));
  }
  if (code && group.inviteEnds) {
    const left = Math.max(0, group.inviteEnds - Date.now());
    const seconds = Math.ceil(left / 1000);
    $('roomHint').textContent = `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    $('inviteBar').style.transform = `scaleX(${left / 180_000})`;
  }
}

function renderSaved() {
  const saved = group.saved;
  const key = saved ? `${saved.name}|${saved.at}` : '';
  $('savedCard').hidden = !saved || dismissedSaved === key || Boolean(group.incoming?.rx);
  if (!saved || key === savedKey) return;
  savedKey = key;
  $('savedName').textContent = `Saved ${saved.name}`;
  $('savedName').title = saved.name;
  $('savedPath').textContent = saved.folder || '';
  $('savedFrom').textContent = saved.from ? ` · from ${saved.from}` : '';
  showThumbnail($('savedImage'), $('savedType'), saved);
  Library.fresh.add(saved.name);
  void Library.refresh().then(async () => {
    const file = Library.files.find((item) => item.name === saved.name);
    if (!file || savedKey !== key) return;
    const thumb = await Library.thumbFor(file);
    if (thumb && !thumb.startsWith('text:') && savedKey === key) {
      $('savedImage').src = thumb;
      $('savedImage').hidden = false;
      $('savedType').hidden = true;
    }
  });
}

function renderToast() {
  const message = group.message;
  const toast = $('feedback');
  if (message === lastToast) return;
  lastToast = message;
  toast.textContent = message;
  toast.classList.toggle('show', Boolean(message));
  toast.dataset.tone = /^(Sent|Saved|Invite code copied|Save folder updated)/.test(message) ? 'ok'
    : /could not|couldn|cancel|declin|expired|left|disconnect|interrupt|invalid|enter |unavailable|no longer|differ/i.test(message) ? 'warn' : '';
  clearTimeout(toastTimer);
  if (message) toastTimer = setTimeout(() => toast.classList.remove('show'), 5200);
}

function render() {
  const { state } = group;
  const inRoom = state === 'room';
  const selected = group.selected;
  const pending = group.verifying;
  const status = state === 'idle' ? 'Offline' : inRoom ? (selected ? 'Connected' : 'Waiting') : 'Connecting…';
  $('setup').hidden = state !== 'idle';
  $('pairing').hidden = state !== 'connecting';
  $('connected').hidden = !inRoom;
  $('sharing').hidden = !selected;
  $('connected').dataset.mode = pending ? 'verify' : selected ? 'share' : 'solo';
  $('waiting').hidden = Boolean(selected || pending);
  $('waitingHint').textContent = group.code
    ? 'Read this code out to your group. Each person who joins checks a short security code with you.'
    : [...group.links.values()].some((link) => link.state === 'connecting')
      ? 'Someone is joining. Connecting your laptops…'
      : 'Waiting for someone to join. If the code expired, end the session and start a new one.';
  $('status').textContent = status;
  $('status').dataset.state = selected ? 'ready' : state === 'idle' ? 'idle' : 'busy';
  $('partner').textContent = selected ? `${group.active.length} verified · files go straight between laptops` :
    pending ? 'One quick check before you can share files.' : 'Nobody has joined yet.';
  renderMembers();
  renderInvite();
  renderVerify(pending);
  renderToast();
  $('left').setAttribute('aria-pressed', String(group.side === 'left'));
  $('right').setAttribute('aria-pressed', String(group.side === 'right'));
  $('dropArea').dataset.side = group.side;
  if (selected) paintAvatar($('dropAvatar'), selected.name);
  $('dropTitle').textContent = selected ? `Send to ${selected.name}` : 'Send a file';
  $('dropHint').textContent = `Drop a file here, or drag it off the ${group.side} edge of your screen. Up to 100\u00a0MB.`;
  $('dropOverlayText').textContent = selected ? `Release to send to ${selected.name}` : 'Release to send';
  $('choose').disabled = Boolean(group.sending) || loading;
  $('dropArea').classList.toggle('busy', Boolean(group.sending));
  const queued = group.queued;
  if (!queued.length && hadOffers) void api.dismissNotice().catch(() => {});
  hadOffers = queued.length > 0;
  $('queuedCount').textContent = queued.length > 1 ? `· ${queued.length} waiting` : '';
  $('incomingOffer').hidden = $('offerLabel').hidden = queued.length < 2 || Boolean(group.receiving);
  options($('incomingOffer'), queued.map((link) => [link.id, `${link.name} · ${link.rx.name}`]), group.incoming?.id);
  outgoing(group.sending);
  incoming(group.incoming);
  $('tabShare').classList.toggle('attention', view !== 'share' && (queued.length > 0 || Boolean(pending)));
  document.title = queued.length ? `(${queued.length}) Fling` : 'Fling';
  $('folderPath').textContent = folder || 'Loading folder…';
  $('folderPath').title = folder;
  renderSaved();
  const edge = selected ? { side: group.side, name: selected.name, recipient: selected.id,
    busy: Boolean(group.sending) } : null;
  const key = JSON.stringify(edge);
  if (key !== previousEdge) {
    previousEdge = key;
    void api.edge(edge).catch(() => {});
  }
}

function showView(next) {
  view = next;
  const share = next === 'share';
  $('viewShare').hidden = !share;
  $('viewLibrary').hidden = share;
  $('tabShare').setAttribute('aria-selected', String(share));
  $('tabLibrary').setAttribute('aria-selected', String(!share));
  if (!share) { Library.render(); void Library.refresh(); }
  update();
}

function run(action) {
  Promise.resolve().then(action).catch((error) => notify(error.message));
}

function pair(kind) {
  const name = $('name').value.trim();
  const code = $('code').value.replace(/\D/g, '');
  if (!name) { $('name').focus(); $('name').classList.add('shake'); return group.status('idle', 'Enter your name so your group knows who you are.'); }
  if (kind === 'join' && !/^\d{8}$/.test(code)) {
    $('code').focus();
    $('code').classList.add('shake');
    return group.status('idle', 'Enter all 8 digits of the session code.');
  }
  myName = name;
  localStorage.setItem('edgeDropEndpoint', $('endpoint').value.trim());
  localStorage.setItem('flingName', name);
  group.connect($('endpoint').value.trim(), kind, name, code);
}

function setMode(joining) {
  $('modeJoin').setAttribute('aria-pressed', String(joining));
  $('modeCreate').setAttribute('aria-pressed', String(!joining));
  $('hostFields').hidden = joining;
  $('joinFields').hidden = !joining;
}

for (const id of ['name', 'code']) $(id).addEventListener('animationend', () => $(id).classList.remove('shake'));
$('host').onclick = () => pair('create');
$('join').onclick = () => pair('join');
$('modeCreate').onclick = () => setMode(false);
$('modeJoin').onclick = () => { setMode(true); $('code').focus(); };
$('name').onkeydown = (event) => { if (event.key === 'Enter') pair($('joinFields').hidden ? 'create' : 'join'); };
$('code').onkeydown = (event) => { if (event.key === 'Enter') pair('join'); };
$('code').addEventListener('paste', () => setTimeout(() => { $('code').value = $('code').value.replace(/\D/g, '').slice(0, 8); }));
$('confirm').onclick = () => run(() => group.verifying?.confirm());
$('rejectCode').onclick = () => run(() => group.verifying?.end('Connection cancelled because the codes were different. Start a new session to try again.'));
$('quit').onclick = () => run(() => api.quit());
$('stopPairing').onclick = $('disconnect').onclick = () => group.end();
$('left').onclick = () => { group.side = 'left'; update(); };
$('right').onclick = () => { group.side = 'right'; update(); };
$('accept').onclick = () => run(() => group.incoming?.accept());
$('cancelTx').onclick = () => run(() => group.sending?.cancelTx());
$('cancelRx').onclick = () => run(() => group.incoming?.cancelRx());
$('downloads').onclick = () => run(() => api.reveal());
$('showSaved').onclick = () => run(() => api.reveal(true));
$('savedPreview').onclick = $('savedOpen').onclick = () => run(() => group.saved && Library.openByName(group.saved.name));
$('savedDismiss').onclick = () => { dismissedSaved = savedKey; update(); };
$('changeFolder').onclick = () => run(async () => {
  const selection = await api.chooseFolder();
  if (selection) { folder = selection; notify('Save folder updated.'); void Library.refresh(); }
});
$('recipient').onchange = (event) => { group.target = event.target.value; update(); };
$('verifySelect').onchange = (event) => { group.verifyId = event.target.value; update(); };
$('incomingOffer').onchange = (event) => { group.offerId = event.target.value; update(); };
$('copyCode').onclick = () => run(async () => {
  await navigator.clipboard.writeText(group.code);
  $('copyLabel').textContent = 'Copied';
  $('copyCode').classList.add('copied');
  setTimeout(() => { $('copyLabel').textContent = 'Copy'; $('copyCode').classList.remove('copied'); }, 1600);
  notify('Invite code copied.');
});
$('tabShare').onclick = () => showView('share');
$('tabLibrary').onclick = () => showView('library');
$('tabShare').onkeydown = $('tabLibrary').onkeydown = (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  const next = view === 'share' ? 'library' : 'share';
  showView(next);
  $(next === 'share' ? 'tabShare' : 'tabLibrary').focus();
};
$('demo').onclick = () => {
  $('endpoint').value = localEndpoint;
  setMode(false);
  update();
  run(() => api.demo());
};
$('endpoint').oninput = update;
$('choose').onclick = () => run(async () => {
  if (loading || group.sending || !group.selected) return;
  loading = true;
  update();
  try {
    const file = await api.choose();
    if (file) await group.offer(file);
  } finally { loading = false; update(); }
});
document.addEventListener('click', (event) => {
  if (!$('appMenu').contains(event.target)) $('appMenu').open = false;
});
setInterval(() => { if (group.code) renderInvite(); }, 1000);
api.onDrag((active) => $('dropArea').classList.toggle('dragging', active));
api.onOffer((file) => run(() => group.offer(file)));
api.onDecision(({ id, accept }) => run(async () => {
  const error = group.decide(id, accept);
  if (error) notify(error);
  await api.decisionResult(id, error);
}));
api.onError((message) => notify(message));
api.config().then((config) => {
  folder = config.folder;
  localEndpoint = `ws://127.0.0.1:${config.demoPort}/pair`;
  const savedEndpoint = localStorage.getItem('edgeDropEndpoint');
  $('endpoint').value = !config.demo && savedEndpoint?.startsWith('wss://') ? savedEndpoint : localEndpoint;
  const savedName = localStorage.getItem('flingName');
  if (savedName && !$('name').value) $('name').value = savedName;
  if (config.demo) {
    $('demo').hidden = true;
    if (!$('name').value) $('name').value = 'Demo partner';
    setMode(true);
  }
  update();
  void Library.refresh();
}).catch(() => {});
update();
