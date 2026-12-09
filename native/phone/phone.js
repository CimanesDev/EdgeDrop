'use strict';
/* Fling on a phone. Every request and reply is sealed with XSalsa20-Poly1305 (tweetnacl) under
   the key from the QR code's URL fragment, which the browser never sends over the network. */
(() => {
  const $ = (id) => document.getElementById(id);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let piece = 512 * 1024;

  function fromB64u(text) {
    const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  // The key: from the QR code the first time, then remembered for this address.
  const store = `flingKey:${location.pathname}`;
  let key = null;
  const fromHash = /[#&]k=([A-Za-z0-9_-]{43})(?:&|$)/.exec(location.hash);
  if (fromHash) {
    key = fromB64u(fromHash[1]);
    try { localStorage.setItem(store, fromHash[1]); } catch {}
    // Keep the key out of the address bar, screenshots and shared links.
    history.replaceState(null, '', location.pathname);
  } else {
    try { const saved = localStorage.getItem(store); if (saved) key = fromB64u(saved); } catch {}
  }

  function stale() {
    try { localStorage.removeItem(store); } catch {}
    $('stale').hidden = false;
    $('sendCard').hidden = $('inboxCard').hidden = $('foot').hidden = true;
    setStatus('off', 'Not connected');
  }
  if (document.body.dataset.stale || !key || key.length !== 32) { stale(); return; }
  $('sendCard').hidden = $('inboxCard').hidden = $('foot').hidden = false;

  function frame(message, data) {
    const json = enc.encode(JSON.stringify(message));
    const out = new Uint8Array(4 + json.length + (data ? data.length : 0));
    new DataView(out.buffer).setUint32(0, json.length);
    out.set(json, 4);
    if (data) out.set(data, 4 + json.length);
    return out;
  }
  function seal(plain) {
    const nonce = nacl.randomBytes(24);
    const box = nacl.secretbox(plain, nonce, key);
    const out = new Uint8Array(24 + box.length);
    out.set(nonce);
    out.set(box, 24);
    return out;
  }
  function open(bytes) {
    const plain = bytes.length > 40 && nacl.secretbox.open(bytes.subarray(24), bytes.subarray(0, 24), key);
    if (!plain) throw new Error('Could not read the reply from your PC.');
    const length = new DataView(plain.buffer, plain.byteOffset).getUint32(0);
    return { json: JSON.parse(dec.decode(plain.subarray(4, 4 + length))), data: plain.subarray(4 + length) };
  }

  class Gone extends Error {}
  async function api(message, data) {
    const response = await fetch('api', { method: 'POST', body: seal(frame(message, data)), cache: 'no-store' });
    if (response.status === 401) throw new Gone(await response.text());
    if (!response.ok) throw new Error(response.status === 413 ? 'That piece was too large.' : 'Your PC did not accept that.');
    const reply = open(new Uint8Array(await response.arrayBuffer()));
    if (reply.json.error) throw new Error(reply.json.error);
    return reply;
  }

  function setStatus(state, text) {
    $('status').dataset.state = state;
    $('status').querySelector('span').textContent = text;
  }
  let toastTimer;
  function toast(text) {
    $('toast').textContent = text;
    $('toast').classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3200);
  }
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

  function size(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  function ext(name) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1, dot + 5) : 'file';
  }
  const IMAGE = /\.(png|jpe?g|gif|webp|bmp|avif|heic)$/i;
  const VIDEO = /\.(mp4|mov|webm|m4v)$/i;
  const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4', pdf: 'application/pdf', txt: 'text/plain' };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  /* ---------------- From the PC ---------------- */
  const shown = new Set();
  function addItem(item) {
    if (shown.has(item.id)) return;
    shown.add(item.id);
    $('empty').hidden = true;
    const row = el('li', 'row');
    if (item.kind === 'text') {
      row.classList.add('text-row');
      row.append(el('span', 'mark', 'Aa'));
      const meta = el('div', 'meta');
      const isLink = /^https?:\/\/\S+$/i.test(item.text);
      meta.append(el('div', 'name', item.text), el('div', 'sub', isLink ? 'Link from your PC' : 'Note from your PC'));
      const copy = el('button', '', 'Copy');
      copy.onclick = () => copyText(item.text);
      row.append(meta, copy);
      if (/^https?:\/\/\S+$/i.test(item.text)) {
        const go = el('a', 'btn primary', 'Open');
        go.href = item.text;
        go.target = '_blank';
        go.rel = 'noopener noreferrer';
        copy.replaceWith(go);
      }
    } else {
      row.append(el('span', 'mark', ext(item.name)));
      const meta = el('div', 'meta');
      const sub = el('div', 'sub', size(item.size));
      meta.append(el('div', 'name', item.name), sub);
      const get = el('button', 'primary', 'Get');
      get.onclick = () => fetchFile(item, row, sub, get);
      row.append(meta, get);
    }
    $('inbox').prepend(row);
  }

  function copyText(text) {
    const area = el('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
    document.body.append(area);
    area.select();
    area.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    area.remove();
    toast(ok ? 'Copied' : 'Press and hold the text to copy it');
  }

  async function fetchFile(item, row, sub, button) {
    button.disabled = true;
    const bar = el('div', 'bar');
    const fill = el('i');
    bar.append(fill);
    sub.after(bar);
    try {
      const count = Math.max(1, Math.ceil(item.size / piece));
      const parts = [];
      for (let n = 0; n < count; n++) {
        const { json, data } = await api({ op: 'get', id: item.id, n });
        if (json.id !== item.id || json.n !== n) throw new Error('Pieces arrived out of order.');
        parts.push(data.slice());
        fill.style.width = `${Math.round(((n + 1) / count) * 100)}%`;
      }
      const type = TYPES[ext(item.name).toLowerCase()] || 'application/octet-stream';
      const url = URL.createObjectURL(new Blob(parts, { type }));
      bar.remove();
      sub.textContent = `${size(item.size)} · ready`;
      const save = el('a', 'btn primary', 'Save');
      save.href = url;
      save.download = item.name;
      button.replaceWith(save);
      if (IMAGE.test(item.name) || VIDEO.test(item.name)) {
        const box = el('div', 'preview');
        const media = IMAGE.test(item.name) ? el('img') : el('video');
        media.src = url;
        if (media.tagName === 'VIDEO') { media.controls = true; media.playsInline = true; }
        else media.alt = item.name;
        box.append(media);
        if (media.tagName === 'IMG') box.append(el('p', '', 'Tip: press and hold the picture to save it to Photos.'));
        row.append(box);
        const thumb = row.querySelector('.mark');
        if (media.tagName === 'IMG') { thumb.textContent = ''; const small = el('img'); small.src = url; small.alt = ''; thumb.append(small); }
      }
    } catch (error) {
      bar.remove();
      sub.textContent = error.message;
      sub.classList.add('err');
      button.disabled = false;
      button.textContent = 'Try again';
      if (error instanceof Gone) stale();
    }
  }

  /* ---------------- To the PC ---------------- */
  const queue = [];
  let sending = false;
  $('files').onchange = () => {
    for (const file of $('files').files) queue.push(uploadRow(file));
    $('files').value = '';
    void pump();
  };
  function uploadRow(file) {
    const row = el('li', 'row');
    const meta = el('div', 'meta');
    const sub = el('div', 'sub', file.size > 100 * 1024 * 1024 ? 'Over 100 MB, too big to send' : `${size(file.size)} · waiting`);
    const bar = el('div', 'bar');
    const fill = el('i');
    bar.append(fill);
    meta.append(el('div', 'name', file.name || 'photo'), sub, bar);
    row.append(el('span', 'mark', ext(file.name || 'file')), meta, el('span'));
    if (IMAGE.test(file.name) && file.size < 20 * 1024 * 1024) {
      const mark = row.querySelector('.mark');
      const img = el('img');
      img.src = URL.createObjectURL(file);
      img.alt = '';
      img.onerror = () => { img.remove(); mark.textContent = ext(file.name); };
      mark.textContent = '';
      mark.append(img);
    }
    $('uploads').prepend(row);
    return { file, sub, fill, bar, skip: file.size > 100 * 1024 * 1024 };
  }
  async function pump() {
    if (sending) return;
    sending = true;
    while (queue.length) {
      const job = queue.shift();
      if (job.skip) { job.bar.remove(); job.sub.classList.add('err'); continue; }
      try {
        await upload(job);
        job.sub.textContent = `${size(job.file.size)} · sent to your PC`;
        job.bar.remove();
      } catch (error) {
        job.sub.textContent = error.message;
        job.sub.classList.add('err');
        job.bar.remove();
        if (error instanceof Gone) { stale(); break; }
      }
    }
    sending = false;
  }
  async function upload({ file, sub, fill }) {
    sub.textContent = `${size(file.size)} · sending…`;
    const name = (file.name || `Photo ${new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.')}.jpg`).replace(/[\\/:*?"<>|]/g, '_');
    const begin = await api({ op: 'begin', name, size: file.size });
    if (begin.json.done) { fill.style.width = '100%'; return; }
    const count = Math.ceil(file.size / piece);
    for (let n = 0; n < count; n++) {
      const bytes = new Uint8Array(await file.slice(n * piece, (n + 1) * piece).arrayBuffer());
      try {
        await api({ op: 'up', fid: begin.json.fid, n }, bytes);
      } catch (error) {
        void api({ op: 'cancel', fid: begin.json.fid }).catch(() => {});
        throw error;
      }
      fill.style.width = `${Math.round(((n + 1) / count) * 100)}%`;
    }
  }

  $('note').oninput = () => {
    $('noteSend').disabled = !$('note').value.trim();
    $('note').style.height = 'auto';
    $('note').style.height = `${Math.min(160, $('note').scrollHeight)}px`;
  };
  $('noteForm').onsubmit = async (event) => {
    event.preventDefault();
    const text = $('note').value.trim();
    if (!text) return;
    $('noteSend').disabled = true;
    try {
      await api({ op: 'text', text });
      $('note').value = '';
      $('note').style.height = '';
      toast('Sent to your PC');
    } catch (error) {
      toast(error.message);
      $('noteSend').disabled = false;
      if (error instanceof Gone) stale();
    }
  };

  /* ---------------- Staying connected ---------------- */
  let after = 0;
  (async function poll() {
    for (;;) {
      try {
        const { json } = await api({ op: 'inbox', after });
        if (json.piece) piece = json.piece;
        setStatus('ready', json.pc ? `Connected to ${json.pc}’s PC` : 'Connected to your PC');
        for (const item of json.items) addItem(item);
        after = json.seq;
      } catch (error) {
        if (error instanceof Gone) { stale(); return; }
        setStatus('off', 'Can’t reach your PC. Same Wi-Fi? Is Fling open?');
        await sleep(2500);
      }
    }
  })();
  // Coming back to the tab: check right away instead of waiting out a stalled request.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && $('status').dataset.state === 'off') setStatus('busy', 'Reconnecting…');
  });
})();
