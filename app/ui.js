'use strict';
const $ = (id) => document.getElementById(id);
let localEndpoint = 'ws://127.0.0.1:8788/pair';
const group = new Group(update);
let scheduled = false;
let previousEdge;
let loading = false;
let folder = '';
let hadOffers = false;

function update() {
  if (scheduled) return;
  scheduled = true;
  // Continue updating the edge target and incoming state while the main window is minimized.
  queueMicrotask(() => { scheduled = false; render(); });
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

function transfer(kind, link) {
  const incoming = kind === 'rx';
  const record = link?.[kind];
  const progress = $(kind + 'Progress');
  const cancel = $(incoming ? 'cancelRx' : 'cancelTx');
  const offered = record?.phase === 'offered';
  $(kind + 'Text').textContent = record
    ? `${record.name} · ${readableSize(record.size)} · ${incoming ? 'From' : 'To'} ${link.name}${incoming && offered ? '' : ' · ' + labels[record.phase]}`
    : incoming ? 'No incoming offers.' : 'No outgoing files.';
  progress.hidden = !record || offered;
  progress.value = record?.size ? record.progress / record.size * 100 : 0;
  cancel.hidden = !record || record.phase === 'verifying';
  cancel.textContent = incoming && offered ? 'Decline' : 'Cancel transfer';
  if (incoming) {
    $('rxText').hidden = Boolean(record);
    $('rxPreview').hidden = !record;
    $('rxFilename').textContent = record?.name || '';
    $('rxFilename').title = record?.name || '';
    $('rxSender').textContent = record
      ? `From ${link.name} · ${readableSize(record.size)}${offered ? '' : ' · ' + labels[record.phase]}` : '';
    showThumbnail($('rxImage'), $('rxType'), record);
    $('accept').hidden = !offered;
    $('accept').disabled = Boolean(group.receiving);
    $('incomingCard').classList.toggle('has-offer', offered);
  }
}

function render() {
  const { state } = group;
  const inRoom = state === 'room';
  const local = /^ws:\/\//i.test($('endpoint').value.trim());
  const selected = group.selected;
  const pending = group.verifying;
  const status = state === 'idle' ? (local ? 'Local demo' : 'Pairing service set') :
    (inRoom ? (selected ? 'Connected' : 'Waiting for groupmates') : 'Connecting');
  $('setup').hidden = state !== 'idle';
  $('pairing').hidden = state !== 'connecting';
  $('connected').hidden = !inRoom;
  $('sharing').hidden = !selected;
  $('status').textContent = status;
  $('status').classList.toggle('ready', Boolean(selected));
  $('partner').textContent = selected ? `${group.active.length} verified groupmate${group.active.length === 1 ? '' : 's'}` :
    'Verify a groupmate to start sharing.';
  $('showCode').hidden = !group.code;
  $('roomCode').textContent = group.code || '';
  $('roomHint').textContent = local ? 'Valid on this PC for 3 minutes.' : 'Share this code within 3 minutes.';
  $('verify').hidden = !pending;
  $('verifyName').textContent = pending?.name || '';
  $('verifyAvatar').textContent = pending?.name ? [...pending.name][0].toUpperCase() : '';
  $('verifySelect').hidden = group.checks.length < 2;
  options($('verifySelect'), group.checks.map((link) => [link.id, link.name]), pending?.id);
  $('verifyFirst').textContent = pending?.verification?.slice(0, 4) || '';
  $('verifyLast').textContent = pending?.verification?.slice(4) || '';
  $('confirm').disabled = Boolean(pending?.confirmed);
  $('confirm').textContent = pending?.confirmed ? `Waiting for ${pending.name}…` : 'Match and connect';
  $('feedback').textContent = group.message;
  $('feedback').parentElement.classList.toggle('sr-only', !group.message ||
    Boolean(group.saved && group.message === `Saved ${group.saved.name}`));
  $('left').setAttribute('aria-pressed', String(group.side === 'left'));
  $('right').setAttribute('aria-pressed', String(group.side === 'right'));
  $('handoff').classList.toggle('left', group.side === 'left');
  $('dropTitle').textContent = selected ? `Send a file to ${selected.name}` : 'Send a file';
  $('dropHint').textContent = `Drop here or on the ${group.side} screen edge · up to 100 MiB`;
  $('choose').disabled = Boolean(group.sending) || loading;
  options($('recipient'), group.active.map((link) => [link.id, link.name]), selected?.id);
  const incoming = group.incoming;
  const queued = group.queued;
  if (!queued.length && hadOffers) void api.dismissNotice().catch(() => {});
  hadOffers = queued.length > 0;
  $('queuedCount').textContent = queued.length > 1 ? `· ${queued.length} waiting` : '';
  $('incomingOffer').hidden = $('offerLabel').hidden = queued.length < 2 || Boolean(group.receiving);
  options($('incomingOffer'), queued.map((link) => [link.id, `${link.name} · ${link.rx.name}`]), incoming?.id);
  transfer('tx', group.sending);
  transfer('rx', incoming);
  $('folderPath').textContent = folder || 'Loading folder…';
  $('folderPath').title = folder;
  $('savedCard').hidden = !group.saved;
  $('savedName').textContent = group.saved ? `Saved ${group.saved.name}` : '';
  $('savedPath').textContent = group.saved?.folder || '';
  const edge = selected ? { side: group.side, name: selected.name, recipient: selected.id,
    busy: Boolean(group.sending) } : null;
  const key = JSON.stringify(edge);
  if (key !== previousEdge) {
    previousEdge = key;
    void api.edge(edge).catch(() => {});
  }
}

function run(action) {
  Promise.resolve().then(action).catch((error) => {
    group.message = error.message;
    update();
  });
}

function pair(kind) {
  const name = $('name').value.trim();
  const code = $('code').value.trim();
  if (!name) { $('name').focus(); return group.status('idle', 'Enter a display name first.'); }
  if (kind === 'join' && !/^\d{8}$/.test(code)) {
    $('code').focus();
    return group.status('idle', 'Enter the eight-digit session code.');
  }
  localStorage.setItem('edgeDropEndpoint', $('endpoint').value.trim());
  group.connect($('endpoint').value.trim(), kind, name, code);
}

function setMode(joining) {
  $('modeJoin').setAttribute('aria-pressed', String(joining));
  $('modeCreate').setAttribute('aria-pressed', String(!joining));
  $('host').hidden = joining;
  $('joinFields').hidden = !joining;
}

$('host').onclick = () => pair('create');
$('join').onclick = () => pair('join');
$('modeCreate').onclick = () => setMode(false);
$('modeJoin').onclick = () => setMode(true);
$('code').onkeydown = (event) => { if (event.key === 'Enter') pair('join'); };
$('confirm').onclick = () => run(() => group.verifying?.confirm());
$('rejectCode').onclick = () => run(() => group.verifying?.end('Connection cancelled. Try a new session if the codes differ.'));
$('quit').onclick = () => run(() => api.quit());
$('stopPairing').onclick = $('disconnect').onclick = () => group.end();
$('left').onclick = () => { group.side = 'left'; update(); };
$('right').onclick = () => { group.side = 'right'; update(); };
$('accept').onclick = () => run(() => group.incoming?.accept());
$('cancelTx').onclick = () => run(() => group.sending?.cancelTx());
$('cancelRx').onclick = () => run(() => group.incoming?.cancelRx());
$('downloads').onclick = () => run(() => api.reveal());
$('showSaved').onclick = () => run(() => api.reveal(true));
$('changeFolder').onclick = () => run(async () => {
  const selection = await api.chooseFolder();
  if (selection) { folder = selection; group.message = 'Save folder updated.'; update(); }
});
$('recipient').onchange = (event) => { group.target = event.target.value; update(); };
$('verifySelect').onchange = (event) => { group.verifyId = event.target.value; update(); };
$('incomingOffer').onchange = (event) => { group.offerId = event.target.value; update(); };
$('copyCode').onclick = () => run(async () => {
  await navigator.clipboard.writeText(group.code);
  group.message = 'Invite code copied.';
  update();
});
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
api.onDrag((active) => $('dropArea').classList.toggle('dragging', active));
api.onOffer((file) => run(() => group.offer(file)));
api.onDecision(({ id, accept }) => run(async () => {
  const error = group.decide(id, accept);
  if (error) { group.message = error; update(); }
  await api.decisionResult(id, error);
}));
api.onError((message) => { group.message = message; update(); });
api.config().then((config) => {
  folder = config.folder;
  localEndpoint = `ws://127.0.0.1:${config.demoPort}/pair`;
  const savedEndpoint = localStorage.getItem('edgeDropEndpoint');
  $('endpoint').value = !config.demo && savedEndpoint?.startsWith('wss://') ? savedEndpoint : localEndpoint;
  if (config.demo) {
    $('demo').hidden = true;
    $('name').value = 'Demo partner';
    setMode(true);
  }
  update();
}).catch(() => {});
update();
