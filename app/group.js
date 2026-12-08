'use strict';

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
  get verifying() { return this.checks.find((link) => link.id === this.verifyId) || this.checks[0]; }
  get sending() { return [...this.links.values()].find((link) => link.tx); }
  get queued() { return this.active.filter((link) => link.rx?.phase === 'offered'); }
  get incoming() {
    return (this.receiving?.rx && this.receiving) ||
      this.queued.find((link) => link.id === this.offerId) || this.queued[0];
  }

  status(state, message = '') {
    this.state = state;
    this.message = message;
    this.update();
  }

  connect(endpoint, kind, name, code) {
    let url;
    try { url = new URL(endpoint); } catch { return this.status('idle', 'Enter a valid pairing service URL.'); }
    if (!(url.protocol === 'wss:' || (url.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) ||
        url.username || url.password || url.hash || url.search) {
      return this.status('idle', 'Use a secure wss:// URL for a remote pairing service.');
    }
    if (url.pathname === '/') url.pathname = '/pair';
    this.end();
    this.side = kind === 'create' ? 'right' : 'left';
    this.status('connecting', 'Connecting to pairing service…');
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
      this.inviteEnds = this.code ? Date.now() + msg.ttl : 0;
      clearTimeout(this.inviteTimer);
      if (this.code) this.inviteTimer = setTimeout(() => { this.code = ''; this.inviteEnds = 0; this.update(); }, msg.ttl);
      return this.status('room');
    }
    if (msg.kind === 'expired') { this.code = ''; this.inviteEnds = 0; return this.update(); }
    if (msg.kind === 'left') {
      const link = this.links.get(msg.id);
      if (!link) return;
      link.end();
      this.links.delete(msg.id);
      this.message = `${link.name} left the session.`;
      return this.update();
    }
    if (msg.kind === 'paired' && !this.links.has(msg.id)) {
      const link = new Peer(() => {
        if (link.message) { this.message = link.message; link.message = ''; }
        this.update();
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

  offer(file) {
    const partner = file.recipient ? this.active.find((link) => link.id === file.recipient) : this.selected;
    if (this.sending) return;
    if (!partner) {
      void api.releaseSource().catch(() => {});
      this.message = 'That recipient is no longer connected.';
      return this.update();
    }
    this.message = '';
    return partner.offer(file);
  }

  notify(link, offer) {
    this.message = `${link.name} wants to send you a file.`;
    void api.notify({ id: offer.id, sender: link.name, name: offer.name, size: offer.size,
      thumbnail: offer.thumbnail }).catch(() => {});
  }

  decide(id, accept) {
    const link = this.queued.find((link) => link.rx.id === id);
    if (!link) return 'This offer is no longer available.';
    if (accept && this.receiving) return 'Finish the current download first.';
    this.offerId = link.id;
    if (accept) void link.accept();
    else link.cancelRx();
    return null;
  }

  end(message = '') {
    clearTimeout(this.connectTimer);
    clearTimeout(this.inviteTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
    for (const link of this.links.values()) link.end();
    this.links.clear();
    this.code = this.target = this.offerId = this.verifyId = '';
    this.status('idle', message);
  }
}
