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
  waiting: 'Queued', receiving: 'Receiving', verifying: 'Verifying' };
let dismissedLink = 0;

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
  const record = link?.txs.values().next().value || null;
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
  $('cancelTx').dataset.id = record?.id || '';
}

function incoming(offer) {
  const link = offer?.link;
  const records = offer?.records || [];
  const record = records[0] || null;
  const offered = record?.phase === 'offered';
  const many = records.length > 1;
  const total = records.reduce((sum, item) => sum + item.size, 0);
  $('incomingCard').hidden = !record;
  $('rxText').textContent = record ? `${record.name} · From ${link.name}` : 'Offers from your group appear here.';
  const label = (item) => item.folder ? item.name.replace(/\.zip$/i, '') : item.name;
  const title = many ? `${records.length} items` : record ? label(record) + (record.folder ? ' (folder)' : '') : '';
  $('rxFilename').textContent = title;
  $('rxFilename').title = many ? records.map((item) => item.name).join('\n') : title;
  $('rxSender').textContent = record ? `From ${link.name} · ${readableSize(total)}${many
    ? ` · ${records.slice(0, 3).map((item) => item.name).join(', ')}${records.length > 3 ? '…' : ''}` : ''}` : '';
  showThumbnail($('rxImage'), $('rxType'), record);
  $('rxPhase').textContent = record ? (offered ? 'Wants to send you' : labels[record.phase]) : '';
  $('rxPhase').dataset.tone = offered ? 'wait' : 'live';
  $('rxMeter').hidden = !record || offered || record.phase === 'preparing';
  $('rxProgress').value = percent(record);
  $('rxPercent').textContent = `${percent(record)}%`;
  $('accept').hidden = !offered;
  $('accept').textContent = many ? 'Accept all' : 'Accept';
  $('accept').dataset.id = record?.id || '';
  $('cancelRx').hidden = !record || record.phase === 'verifying';
  $('cancelRx').textContent = offered ? (many ? 'Decline all' : 'Decline') : 'Cancel';
  $('cancelRx').dataset.id = record?.id || '';
  $('incomingCard').classList.toggle('has-offer', offered);
}

const STATE_TEXT = { ready: 'Ready', verify: 'Checking the code', connecting: 'Connecting…' };
const ICONS = {
  send: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 15V5M5.5 9.5L10 5l4.5 4.5"/></svg>',
  left: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12 5l-5 5 5 5"/></svg>',
  right: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 5l5 5-5 5"/></svg>',
  link: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="4" width="10" height="13" rx="2"/><path d="M8 4V3h4v1M8 9h4M8 12h3"/></svg>'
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
    send.className = 'icon-btn person-send';
    send.innerHTML = ICONS.send;
    send.title = 'Send files';
    send.setAttribute('aria-label', `Choose files to send to ${link.name}`);
    send.disabled = loading;
    send.onclick = () => chooseFor(link.id);
    const share = document.createElement('button');
    share.className = 'icon-btn person-link';
    share.innerHTML = ICONS.link;
    share.title = 'Send a link, text or screenshot';
    share.setAttribute('aria-label', `Send a link, text or copied image to ${link.name}`);
    share.onclick = () => askLink(link);
    actions.append(send, share);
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
      loading]);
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

/** Every transfer in flight, when more than the cards above can show. */
function renderTransfers() {
  const list = group.transfers.filter((item) => item.record.phase !== 'offered');
  const box = $('transferList');
  box.hidden = list.length < 2;
  if (box.hidden) { box.replaceChildren(); return; }
  const rows = list.map(({ link, record, direction }) => {
    const row = document.createElement('li');
    row.className = 'transfer-row';
    row.dataset.direction = direction;
    const mark = document.createElement('span');
    mark.className = 'file-mark sm';
    paintMark(mark, record.name);
    const text = document.createElement('div');
    text.className = 'transfer-text';
    const name = document.createElement('strong');
    name.textContent = record.name;
    name.title = record.name;
    const meta = document.createElement('span');
    meta.textContent = `${direction === 'out' ? `To ${link.name}` : `From ${link.name}`} · ${labels[record.phase] || ''}`;
    text.append(name, meta);
    const bar = document.createElement('progress');
    bar.max = 100;
    bar.value = percent(record);
    bar.setAttribute('aria-label', `${record.name} progress`);
    const stop = document.createElement('button');
    stop.className = 'icon-btn transfer-cancel';
    stop.setAttribute('aria-label', `Cancel ${record.name}`);
    stop.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 6l8 8M14 6l-8 8"/></svg>';
    stop.hidden = record.phase === 'verifying';
    stop.onclick = () => direction === 'out' ? link.cancelTx(record.id) : link.cancelRx(record.id);
    row.append(mark, text, bar, stop);
    return row;
  });
  box.replaceChildren(...rows);
}

/** "from Mia", but "from your phone" mid-sentence. */
const fromLabel = (name) => name === 'Your phone' ? 'your phone' : name;

function renderLink() {
  const item = group.lastLink;
  const show = item && item.at !== dismissedLink && Date.now() - item.at < 10 * 60_000;
  $('linkCard').hidden = !show;
  if (!show) return;
  const text = item.kind === 'text';
  $('linkCard').dataset.kind = text ? 'text' : 'link';
  $('linkTag').textContent = text ? 'Text' : 'Link';
  $('linkTitle').textContent = text ? item.text.split('\n')[0].slice(0, 120) : item.title || item.url;
  $('linkTitle').title = text ? item.text.slice(0, 600) : item.title || item.url;
  $('linkUrl').textContent = text ? (item.text.length > 120 || item.text.includes('\n') ? `${item.text.length} characters` : '') : item.url;
  $('linkFrom').textContent = `from ${fromLabel(item.from)}`;
  $('linkOpen').hidden = text;
}

/** "Send…" from the clipboard: an image (like a screenshot), a link, or text. */
function askLink(link) {
  run(async () => {
    let copied = {};
    try { copied = await api.readClipboard(); } catch {}
    const text = (copied.text || '').trim();
    $('linkDialogTitle').textContent = `Send to ${link.name}`;
    $('linkInput').value = text.length <= 10000 ? text : '';
    $('shareImage').hidden = !copied.image;
    $('shareImageOn').checked = Boolean(copied.image);
    if (copied.image) $('shareImagePreview').src = copied.image;
    $('linkDialog').dataset.recipient = link.id;
    $('shareHint').hidden = link.id === 'phone';
    $('linkDialog').returnValue = '';
    syncShare();
    $('linkDialog').showModal();
    if (!copied.image) $('linkInput').select();
  });
}
function syncShare() {
  const image = !$('shareImage').hidden && $('shareImageOn').checked;
  const text = $('linkInput').value.trim();
  const url = /^https?:\/\/\S{3,}$/i.test(text) && text.length <= 4096;
  $('linkSend').textContent = image ? 'Send image' : url ? 'Send link' : 'Send text';
  $('linkSend').disabled = !image && !text;
  $('linkInput').closest('.field').hidden = image;
}
$('shareImageOn').onchange = syncShare;
$('linkInput').oninput = syncShare;
$('linkDialog').onclose = () => {
  if ($('linkDialog').returnValue !== 'send') return;
  const recipient = $('linkDialog').dataset.recipient;
  if (recipient === 'phone') {
    if (!$('shareImage').hidden && $('shareImageOn').checked) {
      const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
      return run(async () => { await api.phoneClipboardImage(`Screenshot ${stamp}.png`); notify('Sent to your phone'); });
    }
    const text = $('linkInput').value.trim();
    if (text) run(async () => { await api.phoneText(text); notify('Sent to your phone'); });
    return;
  }
  if (!$('shareImage').hidden && $('shareImageOn').checked) {
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
    return run(async () => group.offer(await api.sendClipboardImage(recipient, `Screenshot ${stamp}.png`)));
  }
  const text = $('linkInput').value.trim();
  if (!text) return;
  if (/^https?:\/\/\S{3,}$/i.test(text) && text.length <= 4096) {
    return run(() => group.offer({ recipient, files: [], link: { url: text, title: '' } }));
  }
  run(() => group.offer({ recipient, files: [], text }));
};

/* ---------- Your phone: joins by QR code, sends and receives through a page Fling serves ---------- */
const phone = { connected: false, device: '' };
function applyPhone(status) {
  const was = phone.connected;
  phone.connected = Boolean(status?.connected);
  phone.device = status?.device || '';
  $('phoneConnect').hidden = phone.connected;
  $('phoneCard').hidden = !phone.connected;
  $('phoneStatus').hidden = !phone.connected;
  $('phoneName').textContent = phone.device ? `Your ${phone.device}` : 'Your phone';
  if (phone.connected && !was) {
    try { localStorage.setItem('flingPhone', '1'); } catch {}
    if ($('phoneDialog').open) {
      $('phoneDoneText').textContent = phone.device ? `${phone.device} connected` : 'Phone connected';
      $('phoneDone').hidden = false;
      setTimeout(() => { if ($('phoneDialog').open) $('phoneDialog').close(); }, 1400);
    } else {
      notify(`${phone.device || 'Your phone'} connected`);
    }
  }
}
// With several networks (Wi-Fi plus a cable, say), the phone may only reach one: let people switch.
let phoneUrls = [];
let phoneUrlIndex = 0;
function showPhoneCode(status) {
  phoneUrls = status.urls || [];
  phoneUrlIndex = 0;
  $('phoneQrImage').src = status.qr || '';
  paintPhoneUrl();
}
function paintPhoneUrl() {
  const box = $('phoneUrl');
  box.hidden = phoneUrls.length < 2;
  if (box.hidden) return;
  const host = new URL(phoneUrls[phoneUrlIndex]).hostname;
  delete box.dataset.key;
  paintSecretLine(box, 'Using this PC’s address ', [host], '.');
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'text-btn';
  next.textContent = 'Phone can’t open it? Try another';
  next.onclick = () => run(async () => {
    phoneUrlIndex = (phoneUrlIndex + 1) % phoneUrls.length;
    $('phoneQrImage').src = await api.phoneQr(phoneUrls[phoneUrlIndex]);
    paintPhoneUrl();
  });
  box.append(next);
}
function openPhone() {
  run(async () => {
    const status = await api.phoneOpen(myName || localStorage.getItem('flingName') || '');
    showPhoneCode(status);
    $('phoneDone').hidden = true;
    applyPhone(status);
    $('phoneDialog').showModal();
  });
}
function sentToPhone(names) {
  if (!names?.length) return;
  notify(names.length > 1 ? `Sent ${names.length} files to your phone` : `Sent ${names[0]} to your phone`);
}
$('phoneConnect').onclick = openPhone;
$('phoneShowQr').onclick = openPhone;
// Stops the page for phones. The phone keeps its key, so Connect your phone picks up where it left off.
$('phoneDisconnect').onclick = () => run(async () => {
  applyPhone(await api.phoneStop());
  try { localStorage.setItem('flingPhone', '0'); } catch {}
  notify('Phone disconnected');
});
$('phoneSend').onclick = () => run(async () => sentToPhone(await api.phoneChoose()));
$('phoneText').onclick = () => askLink({ id: 'phone', name: 'your phone' });
// A new code disconnects the phone, so it takes a second click (a stray double-click can't do it).
let forgetArmed = 0;
$('phoneForget').onclick = () => run(async () => {
  if (Date.now() - forgetArmed > 3000) {
    forgetArmed = Date.now();
    $('phoneForget').textContent = 'Click again to disconnect';
    setTimeout(() => { if (Date.now() - forgetArmed >= 3000) $('phoneForget').textContent = 'New code'; }, 3100);
    return;
  }
  forgetArmed = 0;
  $('phoneForget').textContent = 'New code';
  const status = await api.phoneForget();
  showPhoneCode(status);
  $('phoneDone').hidden = true;
  applyPhone(status);
  notify('New code made. Your old phone link no longer works.');
});
api.onPhone?.((event) => {
  if (event.kind === 'state') return void api.phoneStatus().then(applyPhone).catch(() => {});
  const at = Date.now();
  if (event.kind === 'file') {
    group.saved = { name: event.name, folder: event.folder, from: 'Your phone', at };
    History.add({ kind: 'file', name: event.name, from: 'Your phone', session: '', sessionId: '', at });
    Library.fresh.add(event.name);
    void Library.refresh();
    return notify(`Saved ${event.name} from your phone`);
  }
  if (event.kind === 'text') {
    const url = /^https?:\/\/\S{3,}$/i.test(event.text) && event.text.length <= 4096;
    const entry = url ? { kind: 'link', url: event.text, title: '', from: 'Your phone', session: '', sessionId: '', at }
      : { kind: 'text', text: event.text, from: 'Your phone', session: '', sessionId: '', at };
    group.lastLink = entry;
    History.add(entry);
    notify(url ? 'Your phone sent a link' : 'Your phone sent some text');
  }
});
// A phone paired before reconnects by itself once Fling is open again.
try {
  if (localStorage.getItem('flingPhone') === '1') {
    void api.phoneOpen?.(localStorage.getItem('flingName') || '').then(applyPhone).catch(() => {});
  }
} catch {}

let undoTimer;
/** A line with addresses that stay blurred until clicked. Rebuilt only when the text changes. */
function paintSecretLine(box, before, values, after) {
  const key = [before, ...values, after].join('|');
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  const parts = [document.createTextNode(before)];
  values.forEach((value, index) => {
    if (index) parts.push(document.createTextNode(' or '));
    const secret = document.createElement('span');
    secret.className = 'secret';
    secret.textContent = value;
    secret.tabIndex = 0;
    secret.title = 'Click to show';
    secret.setAttribute('role', 'button');
    secret.setAttribute('aria-label', 'Show this PC’s address');
    const reveal = () => { secret.classList.add('shown'); secret.removeAttribute('role'); secret.removeAttribute('title'); secret.setAttribute('aria-label', value); };
    secret.onclick = reveal;
    secret.onkeydown = (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); reveal(); } };
    parts.push(secret);
  });
  parts.push(document.createTextNode(after));
  box.replaceChildren(...parts);
}

function showUndo(message, undo) {
  $('undoText').textContent = message;
  $('undoToast').hidden = false;
  $('undoButton').onclick = () => { undo(); $('undoToast').hidden = true; };
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { $('undoToast').hidden = true; }, 8000);
}

function renderSaved() {
  const saved = group.saved;
  const key = saved ? `${saved.name}|${saved.at}` : '';
  $('savedCard').hidden = !saved || dismissedSaved === key || Boolean(group.incoming) || Boolean(group.sending);
  if (!saved || key === savedKey) return;
  savedKey = key;
  $('savedName').textContent = saved.name;
  $('savedName').title = saved.name;
  $('savedPath').textContent = saved.folder || '';
  $('savedFrom').textContent = saved.from ? `from ${fromLabel(saved.from)}` : '';
  showThumbnail($('savedImage'), $('savedType'), saved);
  if (saved.isFolder) { paintMark($('savedType'), saved.name, 'folder'); $('savedType').dataset.name = ''; }
  $('savedPreview').textContent = saved.isFolder ? 'Open folder' : 'Preview';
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
  if (hosting) paintSecretLine($('hostAddress'), 'If someone can’t find it, they can enter ', addresses, ' under Connection settings.');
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
  $('incomingOffer').hidden = $('offerLabel').hidden = queued.length < 2;
  const offer = group.incoming;
  options($('incomingOffer'), queued.map((item) => [`${item.link.id}|${item.batch}`,
    `${item.link.name} · ${item.records.length > 1 ? `${item.records.length} files` : item.records[0].name}`]),
  offer ? `${offer.link.id}|${offer.batch}` : '');
  const sending = group.sending;
  const flight = sending?.tx;
  if (flight && flight.id !== lastFlight) {
    lastFlight = flight.id;
    document.dispatchEvent(new CustomEvent('fling:send', { detail: { to: sending.id, file: flight } }));
  }
  const first = offer?.records[0];
  if (first && first.id !== lastOffer) {
    lastOffer = first.id;
    document.dispatchEvent(new CustomEvent('fling:offer', { detail: { from: offer.link.id, file: first } }));
  }
  incoming(offer);
  renderSaved();
  outgoing(sending, !$('savedCard').hidden || Boolean(offer));
  renderTransfers();
  // With several transfers running, the list shows them all; keep only offers as big cards.
  if (!$('transferList').hidden) {
    if (offer?.records[0]?.phase !== 'offered') $('incomingCard').hidden = true;
    if (sending?.tx?.phase !== 'offered') $('outgoingCard').hidden = true;
  }
  renderLink();
  $('sessionTitle').hidden = !inRoom || !group.session;
  $('sessionTitle').textContent = group.session?.name || '';
  $('tabShare').classList.toggle('attention', view !== 'share' && (queued.length > 0 || checking));
  document.title = queued.length ? `(${queued.length}) Fling` : 'Fling';
  $('folderPath').textContent = folder || 'Loading folder…';
  $('folderPath').title = folder;
  const seated = (list) => list.filter((link) => link.state === 'ready').map((link) => ({ id: link.id, name: link.name }));
  const edge = active.length ? { left: seated(sides.left), right: seated(sides.right), busy: false } : null;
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
  const sessionName = $('sessionName').value.trim();
  if (typed) return group.connect(typed, kind, name, code, sessionName);
  // Automatic: host on this PC; joiners ask the local network who has this code.
  if (kind === 'create') return group.connect(localEndpoint, kind, name, code, sessionName);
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
$('accept').onclick = () => run(() => { const error = group.decide($('accept').dataset.id, true); if (error) notify(error); });
$('cancelTx').onclick = () => run(() => group.sending?.cancelTx($('cancelTx').dataset.id));
$('cancelRx').onclick = () => run(() => {
  const offer = group.incoming;
  const record = offer?.records[0];
  if (!record) return;
  if (record.phase === 'offered') group.decide(record.id, false);
  else offer.link.cancelRx(record.id);
});
$('linkOpen').onclick = () => run(() => group.lastLink && api.openLink(group.lastLink.url));
$('linkCopy').onclick = () => run(async () => {
  const item = group.lastLink;
  await navigator.clipboard.writeText(item?.kind === 'text' ? item.text : item?.url || '');
  notify(item?.kind === 'text' ? 'Text copied.' : 'Link copied.');
});
$('linkDismiss').onclick = () => { dismissedLink = group.lastLink?.at || 0; update(); };
$('openSettings').onclick = () => {
  $('appMenu').open = false;
  $('settingEdgePreview').checked = Settings.get('edgePreview');
  $('settingAutoAccept').checked = Settings.get('autoAccept');
  $('settingMinimalEdge').checked = Settings.get('minimalEdge');
  $('settingTray').checked = Settings.get('tray');
  $('settingUpdates').checked = Settings.get('updates') !== false;
  $('settingsDialog').showModal();
};
$('settingEdgePreview').onchange = (event) => Settings.set('edgePreview', event.target.checked);
$('settingMinimalEdge').onchange = (event) => Settings.set('minimalEdge', event.target.checked);
$('settingAutoAccept').onchange = (event) => Settings.set('autoAccept', event.target.checked);
$('settingTray').onchange = (event) => Settings.set('tray', event.target.checked);
$('settingUpdates').onchange = (event) => {
  Settings.set('updates', event.target.checked);
  if (event.target.checked) void checkUpdate(false);
};
$('checkNow').onclick = () => void checkUpdate(true);
$('updateLater').onclick = () => {
  try { localStorage.setItem('flingSkipVersion', updateState.release?.version || ''); } catch {}
  $('updateCard').hidden = true;
};
$('updateInstall').onclick = () => run(async () => {
  const release = updateState.release;
  if (!release) return;
  if (!release.signed) return api.openUpdatePage();
  $('updateInstall').disabled = true;
  $('updateInstall').textContent = 'Updating…';
  $('updateMeta').textContent = 'Downloading and checking the signature. Fling restarts by itself.';
  try {
    await api.installUpdate();
  } catch (error) {
    $('updateInstall').disabled = false;
    $('updateInstall').textContent = 'Open download page';
    $('updateMeta').textContent = String(error?.message || error);
    updateState.release = { ...release, signed: false };
  }
});

// Update checks. `updateState.allowed` is false in development builds and automated runs.
const updateState = { allowed: false, release: null };
function showUpdate(release, asked) {
  updateState.release = release;
  let skipped = '';
  try { skipped = localStorage.getItem('flingSkipVersion') || ''; } catch {}
  if (!release || (!asked && skipped === release.version)) return;
  $('updateTitle').textContent = `Fling ${release.version} is ready`;
  $('updateMeta').textContent = release.signed
    ? 'Takes a few seconds. Your files and settings stay.'
    : 'This release is installed from the download page.';
  $('updateInstall').disabled = false;
  $('updateInstall').textContent = release.signed ? 'Update' : 'Open download page';
  $('updateCard').hidden = false;
}
async function checkUpdate(asked) {
  if (!updateState.allowed) {
    if (asked) notify('Updates are off in this copy of Fling.');
    return;
  }
  if (asked) $('checkNow').textContent = 'Checking…';
  try {
    const release = await api.checkUpdate();
    showUpdate(release, asked);
    if (asked && !release) notify('Fling is up to date.', 'ok');
    if (asked && release) $('settingsDialog').close();
  } catch {
    if (asked) notify('Couldn’t reach GitHub to check for updates.');
  } finally {
    $('checkNow').textContent = 'Check now';
  }
}
$('previewEdges').onclick = () => { $('appMenu').open = false; run(() => api.previewEdges()); };
$('downloads').onclick = () => run(() => api.reveal());
$('showSaved').onclick = () => run(() => api.reveal(true));
$('savedPreview').onclick = $('savedOpen').onclick = () => run(() => group.saved && Library.openByName(group.saved.name));
$('savedDismiss').onclick = () => { dismissedSaved = savedKey; update(); };
$('changeFolder').onclick = () => run(async () => {
  const selection = await api.chooseFolder();
  if (selection) { folder = selection; notify('Save folder updated.'); void Library.refresh(); }
});
$('incomingOffer').onchange = (event) => { group.offerId = event.target.value; update(); };
$('sessionName').value = localStorage.getItem('flingSessionName') || '';
$('sessionName').oninput = () => localStorage.setItem('flingSessionName', $('sessionName').value);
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
    if (loading) return;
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
  return document.elementFromPoint(x, y)?.closest('.person[data-state="ready"], .phone-card:not([hidden])') || null;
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
  if (card?.id === 'phoneCard' || (!card && !ready.length && phone.connected)) return sentToPhone(await api.phoneDrop());
  const recipient = card?.dataset.person || (ready.length === 1 ? ready[0].id : null);
  const file = await api.dropTo(recipient);
  if (file) await group.offer(file);
  else if (!recipient) notify('Drop it on the person you want to send it to.');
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
  Settings.sync();
  $('versionLabel').textContent = `Fling ${config.version || ''}`.trim();
  updateState.allowed = Boolean(config.updates);
  if (updateState.allowed && Settings.get('updates') !== false) setTimeout(() => void checkUpdate(false), 4000);
}).catch(() => {});
update();
