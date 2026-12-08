'use strict';

const api = window.edgeDrop;
const MAX = 100 * 1024 * 1024;
const CHUNK = 32 * 1024;
const WINDOW = 16;
const TIMEOUT = 45_000;
const MAX_CONTROL = 24 * 1024;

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
      this.status('connecting', 'Connecting both laptops…');
      this.waitFor(() => this.end('Could not connect both laptops. Check the network or relay.'), 25_000);
      const pc = this.pc = new RTCPeerConnection({ iceServers: msg.ice });
      const send = (payload) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ kind: 'signal', payload })); };
      pc.onicecandidate = ({ candidate }) => { if (candidate) send({ candidate: candidate.toJSON() }); };
      pc.onconnectionstatechange = () => {
        if (this.pc !== pc) return;
        clearTimeout(this.networkTimer);
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.end('The laptop connection closed.');
        if (pc.connectionState === 'disconnected') {
          this.networkTimer = setTimeout(() => this.end('The laptop connection was interrupted.'), 8_000);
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
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',
          new TextEncoder().encode(endpoints.sort().join('|'))));
        if (this.channel !== channel) return;
        this.verification = Array.from(hash.slice(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
        this.waitFor(() => this.end('Connection confirmation expired.'), 90_000);
        this.status('verify');
      } catch { if (this.channel === channel) this.end('Could not verify the connection.'); }
    };
    channel.onclose = () => { if (this.channel === channel) this.end('Your partner disconnected.'); };
    channel.onmessage = ({ data }) => {
      if ((this.queued ||= 0) >= 48) return this.end('The connection sent too much data.');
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
    this.send({ kind: 'confirm', preview: true });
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

  async offer(file) {
    if (this.state !== 'ready' || this.tx) {
      if (!this.tx) void api.releaseSource().catch(() => {});
      return;
    }
    const tx = this.tx = { id: crypto.randomUUID(), ...file, phase: 'preparing', sent: 0, ack: 0, progress: 0 };
    this.message = '';
    this.arm(tx, () => this.cancelTx('The offer timed out.'));
    this.update();
    // Always make a local preview for the sender's own screen; share it only with peers that support previews.
    const preview = imagePreview(await api.thumbnail().catch(() => null));
    const thumbnail = this.remotePreview ? preview : null;
    if (this.tx !== tx || this.state !== 'ready') return;
    tx.preview = preview;
    tx.phase = 'offered';
    this.arm(tx, () => this.cancelTx('The offer timed out.'));
    this.send({ kind: 'offer', id: tx.id, name: tx.name, size: tx.size, ...(thumbnail ? { thumbnail } : {}) });
    this.update();
  }

  async accept() {
    const rx = this.rx;
    if (rx?.phase !== 'offered') return;
    if (this.owner.receiving) return;
    this.owner.receiving = this;
    rx.phase = 'preparing';
    rx.opening = api.receive(rx.name, rx.size);
    this.update();
    try {
      await rx.opening;
      if (this.rx !== rx) return;
      rx.phase = 'receiving';
      this.arm(rx, () => this.cancelRx('The transfer stopped responding.'));
      this.send({ kind: 'accept', id: rx.id });
      this.update();
    } catch {
      if (this.rx === rx) this.cancelRx('Could not create the file in Downloads.');
    }
  }

  async pump(tx) {
    if (tx.pumping || tx.phase !== 'sending') return;
    tx.pumping = true;
    try {
      while (this.tx === tx && tx.sent - tx.ack < WINDOW) {
        const result = await api.read();
        if (this.tx !== tx) return;
        if (result.digest) {
          tx.phase = 'verifying';
          this.send({ kind: 'finish', id: tx.id, digest: result.digest });
          this.update();
          return;
        }
        this.channel.send(result.chunk);
        tx.sent++;
      }
    } catch {
      if (this.tx === tx) this.cancelTx('Could not read or send the source file.');
    } finally { tx.pumping = false; }
  }

  async handle(data) {
    if (typeof data !== 'string') {
      const rx = this.rx;
      if (!rx || rx.phase !== 'receiving') return;
      if (!data.byteLength || data.byteLength > CHUNK) throw Error('Invalid chunk');
      try {
        const bytes = await api.write(new Uint8Array(data));
        if (this.rx !== rx) return;
        rx.progress = bytes;
        this.arm(rx, () => this.cancelRx('The transfer stopped responding.'));
        this.send({ kind: 'ack', id: rx.id, count: ++rx.count, bytes });
        this.update();
      } catch {
        if (this.rx === rx) this.cancelRx('Could not write the received file.');
      }
      return;
    }
    if (data.length > MAX_CONTROL) throw Error('Oversized control message');
    const msg = JSON.parse(data);
    if (msg.kind !== 'offer' && data.length > 2048) throw Error('Oversized control message');
    if (msg.kind === 'confirm') {
      this.remotePreview = msg.preview === true;
      this.remoteConfirmed = true;
      return this.ready();
    }
    if (this.state !== 'ready' || typeof msg.id !== 'string' ||
        !/^[a-f0-9-]{36}$/i.test(msg.id)) throw Error('Invalid transfer message');
    const tx = this.tx?.id === msg.id ? this.tx : null;
    const rx = this.rx?.id === msg.id ? this.rx : null;
    switch (msg.kind) {
      case 'offer':
        if (this.rx || typeof msg.name !== 'string' || !msg.name.length || msg.name.length > 160 ||
            /[<>:"/\\|?*\p{C}]/u.test(msg.name) || !Number.isSafeInteger(msg.size) || msg.size < 0 || msg.size > MAX) {
          this.send({ kind: 'abortRx', id: msg.id });
          return;
        }
        this.rx = { id: msg.id, name: msg.name, size: msg.size, phase: 'offered', count: 0, progress: 0,
          thumbnail: imagePreview(msg.thumbnail) };
        this.message = '';
        this.arm(this.rx, () => this.cancelRx('The incoming offer expired.'));
        this.owner.notify(this, this.rx);
        this.update();
        return;
      case 'accept':
        if (tx?.phase !== 'offered') return;
        tx.phase = 'sending';
        this.arm(tx, () => this.cancelTx('The transfer stopped responding.'));
        this.update();
        void this.pump(tx);
        return;
      case 'ack':
        if (!tx || !['sending', 'verifying'].includes(tx.phase)) return;
        if (msg.count !== tx.ack + 1 || msg.count > tx.sent || !Number.isSafeInteger(msg.bytes) ||
            msg.bytes <= tx.progress || msg.bytes > tx.size) throw Error('Invalid acknowledgement');
        tx.ack = msg.count;
        tx.progress = msg.bytes;
        this.arm(tx, () => this.cancelTx('The transfer stopped responding.'));
        this.update();
        void this.pump(tx);
        return;
      case 'finish':
        if (rx?.phase !== 'receiving') return;
        rx.phase = 'verifying';
        clearTimeout(rx.timer);
        this.update();
        try {
          const saved = await api.finish(msg.digest);
          if (this.rx !== rx) return;
          this.send({ kind: 'complete', id: rx.id });
          this.clearRx();
          this.owner.saved = { ...saved, from: this.name, thumbnail: rx.thumbnail, size: rx.size, at: Date.now() };
          this.message = `Saved ${saved.name}`;
          this.update();
        } catch {
          if (this.rx === rx) this.cancelRx('Could not verify or save the received file.');
        }
        return;
      case 'complete':
        if (tx?.phase !== 'verifying') return;
        this.clearTx();
        this.owner.lastSent = { name: tx.name, size: tx.size, preview: tx.preview, to: this.name, at: Date.now() };
        this.message = `Sent ${tx.name}`;
        this.update();
        return;
      case 'abortTx':
        if (rx) this.cancelRx('Your partner cancelled the file.', false);
        return;
      case 'abortRx':
        if (tx) this.cancelTx('Your partner declined or cancelled the file.', false);
        return;
      default: throw Error('Unknown transfer message');
    }
  }

  clearTx() {
    if (!this.tx) return;
    clearTimeout(this.tx?.timer);
    this.tx = null;
    void api.releaseSource().catch(() => {});
  }

  clearRx() {
    const record = this.rx;
    if (!record) return;
    clearTimeout(record.timer);
    this.rx = null;
    if (this.owner.receiving === this) {
      Promise.resolve(record.opening).catch(() => {}).then(() => api.releaseIncoming()).catch(() => {}).finally(() => {
        if (this.owner.receiving === this) this.owner.receiving = null;
        this.owner.update();
      });
    }
  }

  cancelTx(message = 'Outgoing file cancelled.', notify = true) {
    if (!this.tx) return;
    if (notify && this.channel?.readyState === 'open') this.send({ kind: 'abortTx', id: this.tx.id });
    this.clearTx();
    this.message = message;
    this.update();
  }

  cancelRx(message = 'Incoming file declined.', notify = true) {
    if (!this.rx || (notify && this.rx.phase === 'verifying' && message === 'Incoming file declined.')) return;
    if (notify && this.channel?.readyState === 'open') this.send({ kind: 'abortRx', id: this.rx.id });
    this.clearRx();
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
    this.clearTx();
    this.clearRx();
    this.verification = '';
    this.confirmed = this.remoteConfirmed = false;
    this.remotePreview = false;
    this.candidates = [];
    this.queued = 0;
    this.resetQueues();
    this.status('idle', message);
  }
}
