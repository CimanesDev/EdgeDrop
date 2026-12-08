'use strict';
let localEndpoint = 'ws://127.0.0.1:8788/pair';
let demoPort = 8788;
let addresses = [];
let lan = false;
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
let lastFlight = '';
let lastOffer = '';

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

function outgoing(link, quiet) {
  const record = link?.tx;
  const done = !record && !quiet && group.lastSent && Date.now() - group.lastSent.at < 120_000 ? group.lastSent : null;
  const shown = record || done;
  $('outgoingCard').hidden = !shown;
  $('txText').textContent = record
    ? `${record.name} · ${readableSize(record.size)} · To ${link.name} · ${labels[record.phase]}`
    : 'Nothing sent yet.';
  if (shown) {
    $('txName').textContent = shown.name;
    $('txName').title = shown.name;
    $('txMeta').textContent = record ? `To ${link.name} · ${readableSize(record.size)}`
      : `Delivered to ${done.to} · ${readableSize(done.size)} · ${relativeTime(done.at)}`;
  }
  showThumbnail($('txImage'), $('txType'), shown || null, 'preview');
  $('txPhase').textContent = record ? labels[record.phase] : done ? 'Delivered' : '';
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
  $('incomingCard').hidden = !record;
  $('rxText').textContent = record ? `${record.name} · From ${link.name}` : 'Offers from your group appear here.';
  $('rxFilename').textContent = record?.name || '';
  $('rxFilename').title = record?.name || '';
  $('rxSender').textContent = record ? `From ${link.name} · ${readableSize(record.size)}` : '';
  showThumbnail($('rxImage'), $('rxType'), record);
  $('rxPhase').textContent = record ? (offered ? 'Wants to send you' : labels[record.phase]) : '';
  $('rxPhase').dataset.tone = offered ? 'wait' : 'live';
  $('rxMeter').hidden = !record || offered || record.phase === 'preparing';
  $('rxProgress').value = percent(record);
  $('rxPercent').textContent = `${percent(record)}%`;
  $('accept').hidden = !offered;
  $('accept').disabled = Boolean(group.receiving);
  $('cancelRx').hidden = !record || record.phase === 'verifying';
  $('cancelRx').textContent = offered ? 'Decline' : 'Cancel';
  $('incomingCard').classList.toggle('has-offer', offered);
}

const STATE_TEXT = { ready: 'Ready', verify: 'Checking the code', connecting: 'Connecting…' };
const ICONS = {
  send: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 15V5M5.5 9.5L10 5l4.5 4.5"/></svg>',
  left: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12 5l-5 5 5 5"/></svg>',
  right: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 5l5 5-5 5"/></svg>'
};

// Where each groupmate sits, remembered by name so a group keeps its layout between sessions.
const seats = (() => {
  try { return JSON.parse(localStorage.getItem('flingSeats')) || {}; } catch { return {}; }
})();

function people() {
  return [...group.links.values()].filter((link) => link.name && link.state !== 'idle');
}

function seatOf(link) {
  if (seats[link.name] === 'left' || seats[link.name] === 'right') return seats[link.name];
  const count = { left: 0, right: 0 };
  for (const other of people()) if (other !== link && seats[other.name]) count[seats[other.name]]++;
  const side = count.left === count.right ? group.side : count.left < count.right ? 'left' : 'right';
  seat(link.name, side);
  return side;
}

function seat(name, side) {
  seats[name] = side;
  try { localStorage.setItem('flingSeats', JSON.stringify(seats)); } catch {}
}

function lane(side) {
  return people().filter((link) => seatOf(link) === side);
}

function personCard(link, side) {
  const card = document.createElement('article');
  card.className = 'person';
  card.dataset.person = link.id;
  card.dataset.name = link.name;
  card.dataset.state = link.state;
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  paintAvatar(avatar, link.name);
  const name = document.createElement('strong');
  name.textContent = link.name;
  name.title = link.name;
  const state = document.createElement('span');
  state.className = 'person-state';
  state.textContent = link.state === 'verify' && link.confirmed ? 'Waiting for them' : STATE_TEXT[link.state] || '';
  card.append(avatar, name, state);
  const actions = document.createElement('div');
  actions.className = 'person-actions';
  if (link.state === 'ready') {
    const send = document.createElement('button');
    send.className = 'secondary person-send';
    send.textContent = 'Send file…';
    send.setAttribute('aria-label', `Choose a file to send to ${link.name}`);
    send.disabled = Boolean(group.sending) || loading;
    send.onclick = () => chooseFor(link.id);
    actions.append(send);
  }
  const other = side === 'left' ? 'right' : 'left';
  const move = document.createElement('button');
  move.className = 'icon-btn person-move';
  move.innerHTML = ICONS[other];
  move.setAttribute('aria-label', `${link.name} sits on my ${other}`);
  move.title = `Move to your ${other}`;
  move.onclick = () => { seat(link.name, other); update(); };
  actions.append(move);
  card.append(actions);
  return card;
}

function renderDesk() {
  const sides = { left: lane('left'), right: lane('right') };
  for (const side of ['left', 'right']) {
    const box = $(side === 'left' ? 'peopleLeft' : 'peopleRight');
    const key = JSON.stringify([sides[side].map((link) => [link.id, link.name, link.state, Boolean(link.confirmed)]),
      Boolean(group.sending), loading]);
    if (box.dataset.key === key) continue;
    box.dataset.key = key;
    box.replaceChildren(...sides[side].map((link) => personCard(link, side)));
  }
  $('me').dataset.left = sides.left.some((link) => link.state === 'ready') ? 'on' : 'off';
  $('me').dataset.right = sides.right.some((link) => link.state === 'ready') ? 'on' : 'off';
  return sides;
}

function names(list) {
  const all = list.map((link) => link.name);
  return all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`;
}

function renderVerify(checking) {
  $('verify').hidden = !checking;
  if (!checking) return;
  const code = group.verification || '';
  for (const [id, part] of [['verifyFirst', code.slice(0, 4)], ['verifyLast', code.slice(4)]]) {
    const box = $(id);
    if (box.dataset.code === part) continue;
    box.dataset.code = part;
    box.replaceChildren(...[...part].map((char) => {
      const cell = document.createElement('i');
      cell.textContent = char;
      return cell;
    }));
    document.dispatchEvent(new CustomEvent('fling:code', { detail: box }));
  }
  const checks = group.checks;
  const joining = group.joining;
  const waitingOn = checks.filter((link) => link.confirmed && !link.remoteConfirmed);
  const mine = group.unconfirmed;
  const others = people().filter((link) => link.state === 'ready' || link.state === 'verify');
  $('verifyWho').innerHTML = '';
  $('verifyWho').append(document.createTextNode('Everyone in the group should see this code. Check with '));
  const who = document.createElement('b');
  who.textContent = names(others) || 'your group';
  $('verifyWho').append(who, document.createTextNode('.'));
  const done = !mine.length;
  $('verify').classList.toggle('confirmed', done);
  $('confirm').disabled = !group.canConfirm;
  $('confirmLabel').textContent = done ? 'You confirmed' : joining.length ? 'Waiting for everyone…' : 'It matches';
  $('rejectCode').hidden = done;
  $('verifyWait').hidden = !(done && waitingOn.length) && !joining.length;
  $('verifyWaitText').textContent = joining.length
    ? `${names(joining)} ${joining.length > 1 ? 'are' : 'is'} still connecting.`
    : `Waiting for ${names(waitingOn)} to confirm on their screen.`;
}

function digits(box, code) {
  if (box.dataset.code === code) return;
  box.dataset.code = code;
  box.replaceChildren(...[...code].map((digit, index) => {
    const cell = document.createElement('span');
    cell.textContent = digit;
    if (index === 3) cell.classList.add('gap');
    return cell;
  }));
}

function renderInvite() {
  const code = group.code || '';
  $('showCode').hidden = !code;
  $('roomCode').textContent = code;
  digits($('roomDigits'), code);
  digits($('bigDigits'), code);
}

function renderSaved() {
  const saved = group.saved;
  const key = saved ? `${saved.name}|${saved.at}` : '';
  $('savedCard').hidden = !saved || dismissedSaved === key || Boolean(group.incoming?.rx) || Boolean(group.sending);
  if (!saved || key === savedKey) return;
  savedKey = key;
  $('savedName').textContent = saved.name;
  $('savedName').title = saved.name;
  $('savedPath').textContent = saved.folder || '';
  $('savedFrom').textContent = saved.from ? `from ${saved.from}` : '';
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
  const active = group.active;
  const checking = group.checks.length > 0;
  const status = state === 'idle' ? 'Offline' : inRoom ? (active.length ? 'Connected' : 'Waiting') : 'Connecting…';
  $('setup').hidden = state !== 'idle';
  $('pairing').hidden = state !== 'connecting';
  $('connected').hidden = !inRoom;
  const mode = checking ? 'verify' : active.length ? 'share' : 'solo';
  if ($('connected').dataset.mode !== mode) {
    $('connected').dataset.mode = mode;
    document.dispatchEvent(new CustomEvent('fling:mode', { detail: mode }));
  }
  $('sharing').hidden = mode !== 'share';
  $('waiting').hidden = mode !== 'solo';
  const joining = group.joining.length > 0;
  $('waitingHint').textContent = joining ? 'Someone is joining. Connecting devices…'
    : group.code ? 'Read this code out to your group. They join from their own Fling.'
      : 'Waiting for the others to connect.';
  $('status').textContent = status;
  $('status').dataset.state = active.length ? 'ready' : state === 'idle' ? 'idle' : 'busy';
  $('sessionEmpty').hidden = state !== 'idle';
  $('pairHint').textContent = state === 'connecting' && group.message ? group.message : 'Reaching the pairing service.';
  const hosting = Boolean(group.code) && lan && addresses.length && group.ws?.url.startsWith('ws://127.0.0.1');
  $('hostAddress').hidden = !hosting;
  if (hosting) $('hostAddress').textContent = `If someone can’t find it, they can enter ${addresses.join(' or ')} under Connection settings.`;
  $('disconnect').hidden = !inRoom;
  const everyone = people();
  $('peopleCount').hidden = !inRoom;
  $('peopleCount').textContent = everyone.length
    ? `You and ${everyone.length} ${everyone.length === 1 ? 'other' : 'others'}`
    : 'Just you so far';
  $('partner').textContent = mode === 'share' ? 'Drag a file onto someone, or off that edge of your screen.'
    : mode === 'verify' ? 'Check the group code before anyone can share.'
      : 'Nobody has joined yet.';
  const sides = inRoom ? renderDesk() : { left: [], right: [] };
  renderInvite();
  renderVerify(inRoom && checking);
  renderToast();
  if (myName) { paintAvatar($('meAvatar'), myName); $('meName').textContent = myName; }
  const queued = group.queued;
  if (!queued.length && hadOffers) void api.dismissNotice().catch(() => {});
  hadOffers = queued.length > 0;
  $('queuedCount').textContent = queued.length > 1 ? `· ${queued.length} waiting` : '';
  $('incomingOffer').hidden = $('offerLabel').hidden = queued.length < 2 || Boolean(group.receiving);
  options($('incomingOffer'), queued.map((link) => [link.id, `${link.name} · ${link.rx.name}`]), group.incoming?.id);
  const sending = group.sending;
  if (sending?.tx && sending.tx.id !== lastFlight) {
    lastFlight = sending.tx.id;
    document.dispatchEvent(new CustomEvent('fling:send', { detail: { to: sending.id, file: sending.tx } }));
  }
  const offer = group.incoming;
  if (offer?.rx && offer.rx.id !== lastOffer) {
    lastOffer = offer.rx.id;
    document.dispatchEvent(new CustomEvent('fling:offer', { detail: { from: offer.id, file: offer.rx } }));
  }
  incoming(offer);
  renderSaved();
  outgoing(sending, !$('savedCard').hidden || Boolean(offer?.rx));
  $('tabShare').classList.toggle('attention', view !== 'share' && (queued.length > 0 || checking));
  document.title = queued.length ? `(${queued.length}) Fling` : 'Fling';
  $('folderPath').textContent = folder || 'Loading folder…';
  $('folderPath').title = folder;
  const seated = (list) => list.filter((link) => link.state === 'ready').map((link) => ({ id: link.id, name: link.name }));
  const edge = active.length ? { left: seated(sides.left), right: seated(sides.right), busy: Boolean(sending) } : null;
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

async function pair(kind) {
  const name = $('name').value.trim();
  const code = $('code').value.replace(/\D/g, '');
  if (!name) { $('name').focus(); $('name').classList.add('shake'); return group.status('idle', 'Enter your name so your group knows who you are.'); }
  if (kind === 'join' && !/^\d{8}$/.test(code)) {
    $('code').focus();
    $('code').classList.add('shake');
    return group.status('idle', 'Enter all 8 digits of the session code.');
  }
  myName = name;
  localStorage.setItem('flingName', name);
  let typed = $('endpoint').value.trim();
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(typed)) {
    typed = `ws://${typed.includes(':') ? typed : `${typed}:${demoPort}`}/pair`;
  }
  localStorage.setItem('edgeDropEndpoint', typed);
  if (typed) return group.connect(typed, kind, name, code);
  // Automatic: host on this PC; joiners ask the local network who has this code.
  if (kind === 'create') return group.connect(localEndpoint, kind, name, code);
  group.status('connecting', 'Looking for that session on your network…');
  let found = null;
  try { found = await api.lanFind(code); } catch (error) { return group.status('idle', error.message); }
  if (group.state !== 'connecting' || group.ws) return;
  if (!found) {
    return group.status('idle', 'Couldn’t find that session. Check you’re on the same Wi-Fi as the host, or type the host’s address under Connection settings.');
  }
  group.connect(found, kind, name, code);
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
$('confirm').onclick = () => run(() => group.confirm());
$('rejectCode').onclick = () => run(() => {
  for (const link of group.checks) link.end('Stopped: the group codes were different. Start a new session to try again.');
});
$('quit').onclick = () => run(() => api.quit());
$('stopPairing').onclick = $('disconnect').onclick = () => group.end();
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
$('incomingOffer').onchange = (event) => { group.offerId = event.target.value; update(); };
$('copyCode').onclick = () => run(async () => {
  await navigator.clipboard.writeText(group.code);
  $('copyLabel').textContent = 'Copied';
  $('copyCode').classList.add('copied');
  setTimeout(() => { $('copyLabel').textContent = 'Copy code'; $('copyCode').classList.remove('copied'); }, 1600);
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
function chooseFor(recipient) {
  run(async () => {
    if (loading || group.sending) return;
    loading = true;
    update();
    try {
      const file = await api.choose(recipient);
      if (file) await group.offer(file);
    } finally { loading = false; update(); }
  });
}

// Files dropped on the main window go to the card under the pointer.
function cardAt(x, y) {
  return document.elementFromPoint(x, y)?.closest('.person[data-state="ready"]') || null;
}
let hovered = null;
function hover(card) {
  if (hovered === card) return;
  hovered?.classList.remove('target');
  hovered = card;
  card?.classList.add('target');
}
document.addEventListener('click', (event) => {
  if (!$('appMenu').contains(event.target)) $('appMenu').open = false;
});
api.onDrag((active) => {
  $('desk').classList.toggle('dragging', active);
  if (!active) hover(null);
});
api.onMainDragOver?.(({ x, y }) => hover(cardAt(x, y)));
api.onMainDrop?.(({ x, y }) => run(async () => {
  hover(null);
  $('desk').classList.remove('dragging');
  const ready = group.active;
  const card = cardAt(x, y);
  const recipient = card?.dataset.person || (ready.length === 1 ? ready[0].id : null);
  const file = await api.dropTo(recipient);
  if (file) await group.offer(file);
  else if (!recipient) notify('Drop the file on the person you want to send it to.');
}));
api.onOffer((file) => run(() => group.offer(file)));
api.onDecision(({ id, accept }) => run(async () => {
  const error = group.decide(id, accept);
  if (error) notify(error);
  await api.decisionResult(id, error);
}));
api.onError((message) => notify(message));
api.config().then((config) => {
  folder = config.folder;
  demoPort = config.demoPort;
  localEndpoint = `ws://127.0.0.1:${config.demoPort}/pair`;
  addresses = config.addresses || [];
  lan = Boolean(config.lan);
  const savedEndpoint = localStorage.getItem('edgeDropEndpoint') || '';
  $('endpoint').value = config.demo ? localEndpoint : /^wss:\/\//.test(savedEndpoint) ? savedEndpoint : '';
  $('endpoint').dataset.port = String(config.demoPort);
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
