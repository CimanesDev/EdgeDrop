'use strict';

const api = window.edgeDrop;
const MAX = 100 * 1024 * 1024;
const CHUNK = 32 * 1024;
const WINDOW = 12;
const MAX_ACTIVE = 3;
const MAX_OPEN = 60;
const VERSION = 2;
const UUID = /^[a-f0-9-]{36}$/i;
const TIMEOUT = 45_000;
const MAX_CONTROL = 48 * 1024;

function imagePreview(value) {
  return typeof value === 'string' && value.length <= 22_000 &&
    /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

class Peer {
  constructor(update, owner) {
    this.update = update;
    this.owner = owner;
    this.state = 'idle';
    this.message = '';
    this.txs = new Map();
    this.rxs = new Map();
    this.slots = new Map();
    this.resetQueues();
  }

  resetQueues() {
    this.signals = Promise.resolve();
    this.messages = Promise.resolve();
  }

  status(state, message = '') {
    this.state = state;
    this.message = message;
    this.update();
  }

  waitFor(callback, timeout) {
    clearTimeout(this.timer);
    this.timer = setTimeout(callback, timeout);
  }

  async signal(msg, ws) {
    if (msg.kind === 'paired') {
      if (this.pc) throw Error('Duplicate pairing');
      this.partner = msg.name;
      this.status('connecting');
      this.waitFor(() => this.end(`Could not connect to ${msg.name}. Check the network or relay.`), 25_000);
      const certificate = await this.owner.certificate;
      const pc = this.pc = new RTCPeerConnection({ iceServers: msg.ice, certificates: [certificate] });
      const send = (payload) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ kind: 'signal', payload })); };
      pc.onicecandidate = ({ candidate }) => { if (candidate) send({ candidate: candidate.toJSON() }); };
      pc.onconnectionstatechange = () => {
        if (this.pc !== pc) return;
        clearTimeout(this.networkTimer);
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.end(`The connection to ${this.name} closed.`);
        if (pc.connectionState === 'disconnected') {
          this.networkTimer = setTimeout(() => this.end(`The connection to ${this.name} was interrupted.`), 8_000);
        }
      };
      pc.ondatachannel = ({ channel }) => this.attach(channel, pc);
      if (msg.initiator) {
        this.attach(pc.createDataChannel('edgedrop-v1'), pc);
        await pc.setLocalDescription(await pc.createOffer());
        send({ description: pc.localDescription });
      }
      return;
    }
    if (msg.kind !== 'signal' || !this.pc) throw Error('Unexpected signaling message');
    const pc = this.pc;
    const { description, candidate } = msg.payload;
    if (description) {
      await pc.setRemoteDescription(description);
      for (const queued of this.candidates || []) await pc.addIceCandidate(queued);
      this.candidates = [];
      if (description.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({
          kind: 'signal', payload: { description: pc.localDescription }
        }));
      }
    } else if (candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(candidate);
      else {
        this.candidates ||= [];
        if (this.candidates.length >= 64) throw Error('Too many candidates');
        this.candidates.push(candidate);
      }
    }
  }

  attach(channel, pc) {
    if (this.channel || channel.label !== 'edgedrop-v1' || !channel.ordered || channel.negotiated ||
        channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      channel.close();
      return;
    }
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = async () => {
      try {
        const fingerprint = (description) => description.sdp.match(/^a=fingerprint:sha-256 ([0-9A-F:]+)\r?$/im)?.[1].toUpperCase();
        const endpoints = [fingerprint(pc.localDescription), fingerprint(pc.remoteDescription)];
        if (endpoints.some((item) => !item)) throw Error('Missing endpoint fingerprint');
        if (this.channel !== channel) return;
        [this.localFp, this.remoteFp] = endpoints;
        this.waitFor(() => this.end('Connection confirmation expired.'), 90_000);
        this.status('verify');
      } catch { if (this.channel === channel) this.end('Could not verify the connection.'); }
    };
    channel.onclose = () => { if (this.channel === channel) this.end(`${this.name} disconnected.`); };
    channel.onmessage = ({ data }) => {
      if ((this.queued ||= 0) >= 160) return this.end('The connection sent too much data.');
      this.queued++;
      this.messages = this.messages.then(async () => {
        if (this.channel === channel) await this.handle(data);
      }).catch(() => {
        if (this.channel === channel) this.end('The connection sent invalid transfer data.');
      }).finally(() => { if (this.channel === channel) this.queued--; });
    };
  }

  confirm() {
    if (this.state !== 'verify' || this.confirmed) return;
    this.confirmed = true;
    this.send({ kind: 'confirm', preview: true, version: VERSION, ...(this.owner.session ? { session: this.owner.session } : {}) });
    this.ready();
  }

  ready() {
    if (this.confirmed && this.remoteConfirmed && this.state === 'verify') {
      this.waitFor(() => this.end('The session ended. Pair again to continue.'), 2 * 60 * 60_000);
      this.status('ready');
    } else this.update();
  }

  send(message) {
    if (this.channel?.readyState !== 'open') throw Error('Connection unavailable');
    this.channel.send(JSON.stringify(message));
  }

  arm(record, fn) {
    clearTimeout(record.timer);
    record.timer = setTimeout(fn, record.phase === 'offered' ? 90_000 : TIMEOUT);
  }

  /** The first outgoing transfer, for screens that show one at a time. */
  get tx() { return this.txs.values().next().value || null; }
  get rx() { return this.rxs.values().next().value || null; }

  async offer(staged) {
    const files = staged.files || [];
    if (this.state !== 'ready') {
      for (const file of files) void api.releaseSource(file.id).catch(() => {});
      return;
    }
    const batch = crypto.randomUUID();
    const records = files.map((file) => ({ id: file.id, batch, count: files.length, name: file.name, size: file.size,
      folder: Boolean(file.folder), phase: 'preparing', sent: 0, ack: 0, progress: 0, to: this.name }));
    for (const tx of records) {
      this.txs.set(tx.id, tx);
      this.arm(tx, () => this.cancelTx(tx.id, 'The offer timed out.'));
    }
    this.message = '';
    this.update();
    for (const tx of records) {
      // Always make a local preview for the sender's own screen; share it only with peers that support previews.
      const preview = imagePreview(await api.thumbnail(tx.id).catch(() => null));
      if (this.txs.get(tx.id) !== tx || this.state !== 'ready') continue;
      const thumbnail = this.remotePreview ? preview : null;
      tx.preview = preview;
      tx.phase = 'offered';
      this.arm(tx, () => this.cancelTx(tx.id, 'The offer timed out.'));
      this.send({ kind: 'offer', id: tx.id, batch, count: tx.count, name: tx.name, size: tx.size,
        ...(tx.folder ? { folder: true } : {}), ...(thumbnail ? { thumbnail } : {}) });
    }
    this.update();
  }

  sendText(text) {
    if (this.state !== 'ready') return;
    this.send({ kind: 'text', id: crypto.randomUUID(), text });
    this.message = `Sent text to ${this.name}`;
    this.update();
  }

  sendLink(link) {
    if (this.state !== 'ready') return;
    this.send({ kind: 'link', id: crypto.randomUUID(), url: link.url, title: link.title || '' });
    this.owner.lastSent = { name: link.title || link.url, url: link.url, link: true, size: 0, to: this.name, at: Date.now() };
    this.message = `Sent link to ${this.name}`;
    this.update();
  }

  async accept(id) {
    const rx = this.rxs.get(id);
    if (rx?.phase !== 'offered') return;
    rx.phase = 'preparing';
    rx.opening = api.receive(rx.id, rx.name, rx.size);
    this.update();
    try {
      await rx.opening;
      if (this.rxs.get(id) !== rx) return;
      let slot = 0;
      while (this.slots.has(slot)) slot++;
      if (slot > 255) throw Error('No free slot');
      this.slots.set(slot, rx);
      rx.slot = slot;
      rx.phase = 'receiving';
      this.arm(rx, () => this.cancelRx(rx.id, 'The transfer stopped responding.'));
      this.send({ kind: 'accept', id: rx.id, slot });
      this.update();
    } catch {
      if (this.rxs.get(id) === rx) this.cancelRx(rx.id, 'Could not create the file in your save folder.');
    }
  }

  /** Start sending accepted files, a few at a time so every transfer keeps moving. */
  schedule() {
    let active = [...this.txs.values()].filter((tx) => tx.phase === 'sending').length;
    for (const tx of this.txs.values()) {
      if (active >= MAX_ACTIVE) break;
      if (tx.phase !== 'waiting') continue;
      tx.phase = 'sending';
      active++;
      this.arm(tx, () => this.cancelTx(tx.id, 'The transfer stopped responding.'));
      void this.pump(tx);
    }
    this.update();
  }

  async pump(tx) {
    if (tx.pumping || tx.phase !== 'sending') return;
    tx.pumping = true;
    try {
      while (this.txs.get(tx.id) === tx && tx.sent - tx.ack < WINDOW) {
        const result = await api.read(tx.id);
        if (this.txs.get(tx.id) !== tx) return;
        if (result.digest) {
          tx.phase = 'verifying';
          this.send({ kind: 'finish', id: tx.id, digest: result.digest });
          this.schedule();
          return;
        }
        const frame = new Uint8Array(result.chunk.byteLength + 1);
        frame[0] = tx.slot;
        frame.set(result.chunk, 1);
        this.channel.send(frame);
        tx.sent++;
      }
    } catch {
      if (this.txs.get(tx.id) === tx) this.cancelTx(tx.id, 'Could not read or send the source file.');
    } finally { tx.pumping = false; }
  }

  async handle(data) {
    if (typeof data !== 'string') {
      if (data.byteLength < 2 || data.byteLength > CHUNK + 1) throw Error('Invalid chunk');
      const rx = this.slots.get(new Uint8Array(data, 0, 1)[0]);
      if (!rx || rx.phase !== 'receiving') return;
      try {
        const bytes = await api.write(rx.id, data.slice(1));
        if (this.rxs.get(rx.id) !== rx) return;
        rx.progress = bytes;
        this.arm(rx, () => this.cancelRx(rx.id, 'The transfer stopped responding.'));
        this.send({ kind: 'ack', id: rx.id, count: ++rx.count, bytes });
        this.update();
      } catch {
        if (this.rxs.get(rx.id) === rx) this.cancelRx(rx.id, 'Could not write the received file.');
      }
      return;
    }
    if (data.length > MAX_CONTROL) throw Error('Oversized control message');
    const msg = JSON.parse(data);
    if (!['offer', 'link', 'text'].includes(msg.kind) && data.length > 2048) throw Error('Oversized control message');
    if (msg.kind === 'confirm') {
      if (msg.version !== VERSION) {
        return this.end(`${this.name} has a different version of Fling. Update both PCs from the Fling website.`);
      }
      this.remotePreview = msg.preview === true;
      this.remoteConfirmed = true;
      this.owner.learnSession?.(msg.session);
      return this.ready();
    }
    if (this.state !== 'ready' || typeof msg.id !== 'string' || !UUID.test(msg.id)) throw Error('Invalid transfer message');
    const tx = this.txs.get(msg.id) || null;
    const rx = this.rxs.get(msg.id) || null;
    switch (msg.kind) {
      case 'offer': {
        const batch = typeof msg.batch === 'string' && UUID.test(msg.batch) ? msg.batch : msg.id;
        const count = Number.isSafeInteger(msg.count) && msg.count > 0 && msg.count <= 20 ? msg.count : 1;
        if (rx || tx || this.rxs.size >= MAX_OPEN || typeof msg.name !== 'string' || !msg.name.length ||
            msg.name.length > 160 || /[<>:"/\\|?*\p{C}]/u.test(msg.name) || !Number.isSafeInteger(msg.size) ||
            msg.size < 0 || msg.size > MAX) {
          this.send({ kind: 'abortRx', id: msg.id });
          return;
        }
        // `count` counts acknowledged chunks; `batchSize` is how many files came in this offer.
        const record = { id: msg.id, batch, batchSize: count, name: msg.name, size: msg.size, phase: 'offered',
          folder: msg.folder === true && /\.zip$/i.test(msg.name),
          count: 0, progress: 0, from: this.name, thumbnail: imagePreview(msg.thumbnail) };
        this.rxs.set(msg.id, record);
        this.message = '';
        this.arm(record, () => this.cancelRx(record.id, 'The incoming offer expired.'));
        this.owner.notify(this, record);
        this.update();
        return;
      }
      case 'link': {
        const url = typeof msg.url === 'string' ? msg.url.trim() : '';
        if (url.length > 4096 || !/^https?:\/\/[^\s]+$/i.test(url)) throw Error('Invalid link');
        const title = typeof msg.title === 'string' ? msg.title.replace(/\p{C}/gu, ' ').trim().slice(0, 300) : '';
        this.owner.receivedLink(this, { id: msg.id, url, title });
        return;
      }
      case 'text': {
        if (typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 10_000) throw Error('Invalid text');
        this.owner.receivedText(this, { id: msg.id, text: msg.text });
        return;
      }
      case 'accept':
        if (tx?.phase !== 'offered' || !Number.isInteger(msg.slot) || msg.slot < 0 || msg.slot > 255 ||
            [...this.txs.values()].some((other) => other !== tx && other.slot === msg.slot &&
              ['waiting', 'sending', 'verifying'].includes(other.phase))) throw Error('Invalid acceptance');
        tx.slot = msg.slot;
        tx.phase = 'waiting';
        this.arm(tx, () => this.cancelTx(tx.id, 'The transfer stopped responding.'));
        this.schedule();
        return;
      case 'ack':
        if (!tx || !['sending', 'verifying'].includes(tx.phase)) return;
        if (msg.count !== tx.ack + 1 || msg.count > tx.sent || !Number.isSafeInteger(msg.bytes) ||
            msg.bytes <= tx.progress || msg.bytes > tx.size) throw Error('Invalid acknowledgement');
        tx.ack = msg.count;
        tx.progress = msg.bytes;
        this.arm(tx, () => this.cancelTx(tx.id, 'The transfer stopped responding.'));
        this.update();
        void this.pump(tx);
        return;
      case 'finish':
        if (rx?.phase !== 'receiving' || typeof msg.digest !== 'string') return;
        rx.phase = 'verifying';
        clearTimeout(rx.timer);
        this.update();
        try {
          const saved = await api.finish(rx.id, msg.digest);
          if (this.rxs.get(rx.id) !== rx) return;
          this.send({ kind: 'complete', id: rx.id });
          this.clearRx(rx.id);
          if (rx.folder) {
            // Folders travel zipped; unpack into a new folder and keep the zip only if that fails.
            try {
              saved.name = await api.unpackFolder(saved.name);
              saved.isFolder = true;
            } catch (error) { this.owner.message = error.message; }
          }
          this.owner.received(this, saved, rx);
          this.message = saved.isFolder ? `Saved folder ${saved.name}` : `Saved ${saved.name}`;
          this.update();
        } catch {
          if (this.rxs.get(rx.id) === rx) this.cancelRx(rx.id, 'Could not verify or save the received file.');
        }
        return;
      case 'complete': {
        if (tx?.phase !== 'verifying') return;
        this.clearTx(tx.id);
        this.owner.lastSent = { name: tx.name, size: tx.size, preview: tx.preview, to: this.name, at: Date.now() };
        const left = [...this.txs.values()].filter((other) => other.batch === tx.batch).length;
        if (tx.count === 1) this.message = `Sent ${tx.name}`;
        else if (!left) this.message = `Sent ${tx.count} files to ${this.name}`;
        this.update();
        return;
      }
      case 'abortTx':
        if (rx) this.cancelRx(rx.id, `${this.name} cancelled ${rx.name}.`, false);
        return;
      case 'abortRx':
        if (tx) this.cancelTx(tx.id, `${this.name} declined or cancelled ${tx.name}.`, false);
        return;
      default: throw Error('Unknown transfer message');
    }
  }

  clearTx(id) {
    const record = this.txs.get(id);
    if (!record) return;
    clearTimeout(record.timer);
    this.txs.delete(id);
    void api.releaseSource(id).catch(() => {});
    if (this.state === 'ready') this.schedule();
  }

  clearRx(id) {
    const record = this.rxs.get(id);
    if (!record) return;
    clearTimeout(record.timer);
    this.rxs.delete(id);
    if (record.slot != null && this.slots.get(record.slot) === record) this.slots.delete(record.slot);
    if (record.opening) {
      Promise.resolve(record.opening).catch(() => {}).then(() => api.releaseIncoming(id)).catch(() => {})
        .finally(() => this.owner.update());
    }
  }

  cancelTx(id, message = 'Outgoing file cancelled.', notify = true) {
    if (!this.txs.has(id)) return;
    if (notify && this.channel?.readyState === 'open') this.send({ kind: 'abortTx', id });
    this.clearTx(id);
    this.message = message;
    this.update();
  }

  cancelRx(id, message = 'Incoming file declined.', notify = true) {
    const record = this.rxs.get(id);
    if (!record || (notify && record.phase === 'verifying' && message === 'Incoming file declined.')) return;
    if (notify && this.channel?.readyState === 'open') this.send({ kind: 'abortRx', id });
    this.clearRx(id);
    this.message = message;
    this.update();
  }

  end(message = '') {
    clearTimeout(this.timer);
    clearTimeout(this.networkTimer);
    const { pc, channel } = this;
    this.pc = this.channel = null;
    channel?.close();
    pc?.close();
    for (const id of [...this.txs.keys()]) this.clearTx(id);
    for (const id of [...this.rxs.keys()]) this.clearRx(id);
    this.slots.clear();
    this.localFp = this.remoteFp = '';
    this.confirmed = this.remoteConfirmed = false;
    this.remotePreview = false;
    this.candidates = [];
    this.queued = 0;
    this.resetQueues();
    this.status('idle', message);
  }
}
