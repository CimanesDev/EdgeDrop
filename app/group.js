'use strict';

function defaultSessionName() {
  return `Session · ${new Date().toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
}

class Group {
  constructor(update) {
    this.update = update;
    this.links = new Map();
    this.side = 'right';
    this.state = 'idle';
    this.message = '';
  }

  get active() { return [...this.links.values()].filter((link) => link.state === 'ready'); }
  get selected() { return this.active.find((link) => link.id === this.target) || this.active[0]; }
  get checks() { return [...this.links.values()].filter((link) => link.state === 'verify'); }
  get joining() { return [...this.links.values()].filter((link) => link.state === 'connecting'); }
  get unconfirmed() { return this.checks.filter((link) => !link.confirmed); }
  get canConfirm() { return Boolean(this.verification) && !this.joining.length && this.unconfirmed.length > 0; }

  // One code for the whole group: every device uses a single certificate on all of its links,
  // so everyone hashes the same set of fingerprints. A tampered link changes the set for both ends.
  async sync() {
    const prints = new Set();
    for (const link of this.links.values()) {
      if ((link.state === 'verify' || link.state === 'ready') && link.remoteFp) {
        prints.add(link.localFp);
        prints.add(link.remoteFp);
      }
    }
    const key = [...prints].sort().join('|');
    if (key === this.codeKey) return;
    this.codeKey = key;
    if (prints.size < 2) { this.verification = ''; return this.update(); }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
    if (this.codeKey !== key) return;
    this.verification = Array.from(hash.slice(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
    this.update();
  }

  confirm() {
    if (!this.canConfirm) return false;
    for (const link of this.unconfirmed) link.confirm();
    return true;
  }
  /** Every transfer in flight, as { link, record, direction }. */
  get transfers() {
    const list = [];
    for (const link of this.links.values()) {
      for (const record of link.txs.values()) list.push({ link, record, direction: 'out' });
      for (const record of link.rxs.values()) list.push({ link, record, direction: 'in' });
    }
    return list;
  }
  get sending() { return [...this.links.values()].find((link) => link.txs.size); }
  /** Offers waiting for an answer, grouped by batch: [{ link, batch, records }]. */
  get offers() {
    const batches = new Map();
    for (const link of this.active) {
      for (const record of link.rxs.values()) {
        if (record.phase !== 'offered') continue;
        const key = `${link.id}|${record.batch}`;
        if (!batches.has(key)) batches.set(key, { link, batch: record.batch, records: [] });
        batches.get(key).records.push(record);
      }
    }
    return [...batches.values()];
  }
  get queued() { return this.offers; }
  /** The offer batch on show, else the first file arriving. */
  get incoming() {
    const offers = this.offers;
    const chosen = offers.find((offer) => `${offer.link.id}|${offer.batch}` === this.offerId) || offers[0];
    if (chosen) return chosen;
    const arriving = this.transfers.find((item) => item.direction === 'in');
    return arriving ? { link: arriving.link, batch: arriving.record.batch, records: [arriving.record] } : null;
  }

  learnSession(session) {
    if (this.session || !session || typeof session.id !== 'string' || typeof session.name !== 'string' ||
        session.id.length > 64 || session.name.length > 60) return;
    this.session = { id: session.id, name: session.name.replace(/\p{C}/gu, ' ').trim() || 'Session' };
    this.update();
  }

  status(state, message = '') {
    this.state = state;
    this.message = message;
    this.update();
  }

  connect(endpoint, kind, name, code, sessionName = '') {
    let url;
    try { url = new URL(endpoint); } catch { return this.status('idle', 'Enter a valid pairing service URL.'); }
    // Plain ws:// is only for this PC or a host on the local network (private addresses).
    const nearby = ['127.0.0.1', 'localhost'].includes(url.hostname) ||
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d{1,3}\.\d{1,3}(\.\d{1,3})?$/.test(url.hostname);
    if (!(url.protocol === 'wss:' || (url.protocol === 'ws:' && nearby)) ||
        url.username || url.password || url.hash || url.search) {
      return this.status('idle', 'Use a secure wss:// address, or a ws:// address on your local network.');
    }
    if (url.pathname === '/') url.pathname = '/pair';
    this.end();
    this.session = kind === 'create'
      ? { id: crypto.randomUUID(), name: sessionName.trim().slice(0, 60) || defaultSessionName() } : null;
    this.side = kind === 'create' ? 'right' : 'left';
    this.status('connecting', 'Connecting to pairing service…');
    this.certificate = RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
    this.certificate.catch(() => {});
    const ws = this.ws = new WebSocket(url);
    this.connectTimer = setTimeout(() => this.end('Could not reach the pairing service.'), 15_000);
    ws.onopen = () => ws.send(JSON.stringify({ version: 2, kind, name, code }));
    ws.onclose = () => { if (this.ws === ws) this.end('Pairing service disconnected.'); };
    ws.onmessage = ({ data }) => {
      if (this.ws !== ws) return;
      try { this.handle(JSON.parse(data), ws); }
      catch { this.end('The pairing service returned an invalid response.'); }
    };
  }

  handle(msg, ws) {
    if (typeof msg.kind !== 'string') throw Error('Unexpected message');
    if (msg.kind === 'error' || msg.kind === 'closed') {
      return this.end(msg.kind === 'closed' ? 'The host ended the session.' : msg.message);
    }
    if (msg.kind === 'room') {
      clearTimeout(this.connectTimer);
      this.code = msg.host ? msg.code : '';
      return this.status('room');
    }
    if (msg.kind === 'left') {
      const link = this.links.get(msg.id);
      if (!link) return;
      link.end();
      this.links.delete(msg.id);
      this.message = `${link.name} left the session.`;
      this.update();
      return void this.sync();
    }
    if (msg.kind === 'paired' && !this.links.has(msg.id)) {
      const link = new Peer(() => {
        if (link.message) { this.message = link.message; link.message = ''; }
        this.update();
        void this.sync();
      }, this);
      link.id = msg.id;
      link.name = msg.name;
      link.signaler = {
        get readyState() { return ws.readyState; },
        send: (payload) => ws.send(JSON.stringify({ ...JSON.parse(payload), to: link.id }))
      };
      this.links.set(msg.id, link);
    }
    const link = this.links.get(msg.id);
    if (!link || !['paired', 'signal'].includes(msg.kind)) return;
    link.signals = link.signals.then(() => {
      if (this.ws === ws && this.links.get(msg.id) === link) return link.signal(msg, link.signaler);
    }).catch(() => {
      if (this.links.get(msg.id) === link) link.end(`Could not connect to ${link.name}.`);
    });
  }

  offer(staged) {
    const partner = staged.recipient ? this.active.find((link) => link.id === staged.recipient) : this.selected;
    if (!partner) {
      for (const file of staged.files || []) void api.releaseSource(file.id).catch(() => {});
      this.message = 'That recipient is no longer connected.';
      return this.update();
    }
    this.message = '';
    if (staged.link) return partner.sendLink(staged.link);
    if (staged.text) return partner.sendText(staged.text);
    return partner.offer(staged);
  }

  /** Offers arrive one file at a time; notify once per batch, after the last one lands. */
  notify(link, record) {
    if (Settings.get('autoAccept')) {
      this.message = `Receiving from ${link.name}…`;
      void link.accept(record.id);
      return;
    }
    const key = `${link.id}|${record.batch}`;
    clearTimeout(this.noticeTimers?.get(key));
    this.noticeTimers ||= new Map();
    this.noticeTimers.set(key, setTimeout(() => {
      this.noticeTimers.delete(key);
      const records = [...link.rxs.values()].filter((item) => item.batch === record.batch && item.phase === 'offered');
      if (!records.length) return;
      const count = records.length;
      this.message = count > 1 ? `${link.name} wants to send you ${count} files.` : `${link.name} wants to send you a file.`;
      this.update();
      void api.notify({ id: records[0].id, sender: link.name, name: count > 1 ? `${count} files` : records[0].name,
        size: records.reduce((sum, item) => sum + item.size, 0), thumbnail: records[0].thumbnail, count }).catch(() => {});
    }, 160));
  }

  receivedLink(link, item) {
    const entry = { ...item, kind: 'link', from: link.name, session: this.session?.name || '', sessionId: this.session?.id || '', at: Date.now() };
    this.lastLink = entry;
    History.add({ kind: 'link', url: item.url, title: item.title, from: link.name, session: entry.session,
      sessionId: entry.sessionId, at: entry.at });
    this.message = `${link.name} sent you a link`;
    this.update();
    void api.notify({ id: item.id, sender: link.name, name: (item.title || item.url).slice(0, 150), size: 0, link: true,
      thumbnail: null, url: item.url }).catch(() => {});
  }

  receivedText(link, item) {
    const entry = { kind: 'text', text: item.text, from: link.name, session: this.session?.name || '',
      sessionId: this.session?.id || '', at: Date.now() };
    this.lastLink = entry;
    History.add(entry);
    this.message = `${link.name} sent you some text`;
    this.update();
    void api.notify({ id: item.id, sender: link.name, name: item.text.replace(/\s+/g, ' ').trim().slice(0, 150),
      size: 0, thumbnail: null, text: true }).catch(() => {});
  }

  received(link, saved, record) {
    this.saved = { ...saved, from: link.name, thumbnail: record.thumbnail, size: record.size, at: Date.now() };
    History.add({ kind: saved.isFolder ? 'folder' : 'file', name: saved.name, from: link.name, session: this.session?.name || '',
      sessionId: this.session?.id || '', at: this.saved.at });
  }

  /** Accept or decline every file in the batch that holds `id`. */
  decide(id, accept) {
    for (const link of this.active) {
      const record = link.rxs.get(id);
      if (!record) continue;
      if (record.phase !== 'offered') return 'This offer is no longer available.';
      this.offerId = `${link.id}|${record.batch}`;
      for (const item of [...link.rxs.values()]) {
        if (item.batch !== record.batch || item.phase !== 'offered') continue;
        if (accept) void link.accept(item.id);
        else link.cancelRx(item.id);
      }
      return null;
    }
    return 'This offer is no longer available.';
  }

  end(message = '') {
    clearTimeout(this.connectTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
    for (const link of this.links.values()) link.end();
    this.links.clear();
    this.code = this.target = this.offerId = this.verification = this.codeKey = '';
    this.session = null;
    this.status('idle', message);
  }
}
