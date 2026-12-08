'use strict';
const http = require('node:http');
const { isIP } = require('node:net');
const { randomInt, randomUUID, createHmac } = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const desktopOrigins = new Set(['null', 'file://', 'http://tauri.localhost', 'https://tauri.localhost']);

function createServer({ turnUrls = [], turnSecret, stunUrl = '', trustProxy = false } = {}) {
  if (turnUrls.length && !turnSecret) throw new Error('Set TURN_SECRET when configuring TURN.');
  const rooms = new Map();
  const maxMembers = 6;
  const attempts = new Map();
  const connections = new Map();
  const ttl = 180_000;
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/health' ? 200 : 404, { 'Content-Type': 'text/plain' });
    res.end(req.url === '/health' ? 'ok' : 'Not found');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
  const send = (ws, message) => {
    if (ws?.readyState === WebSocket.OPEN) {
      if (ws.bufferedAmount > 128 * 1024) ws.terminate();
      else ws.send(JSON.stringify(message));
    }
  };
  const error = (ws, message) => send(ws, { kind: 'error', message });
  const leave = (ws) => {
    const room = ws.room;
    ws.room = null;
    if (!room) return;
    room.members.delete(ws.id);
    for (const member of room.members.values()) {
      if (room.host === ws) {
        member.room = null;
        send(member, { kind: 'closed' });
      } else send(member, { kind: 'left', id: ws.id });
    }
    if (room.host === ws) rooms.delete(room.code);
  };
  const ice = () => {
    const config = stunUrl ? [{ urls: stunUrl }] : [];
    if (turnUrls.length) {
      const username = `${Math.floor(Date.now() / 1000) + 7200}:${randomUUID()}`;
      const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
      config.push({ urls: turnUrls, username, credential });
    }
    return config;
  };
  const gate = (key) => {
    const now = Date.now();
    const entry = attempts.get(key);
    if (!entry || entry.until < now) {
      attempts.set(key, { until: now + 60_000, count: 1 });
      return true;
    }
    return ++entry.count <= 25;
  };

  server.on('upgrade', (req, socket, head) => {
    const forwarded = req.headers['x-real-ip'];
    const ip = trustProxy && typeof forwarded === 'string' && isIP(forwarded) ?
      forwarded : req.socket.remoteAddress;
    const count = connections.get(ip) || 0;
    if (req.url !== '/pair' || wss.clients.size >= 500 || count >= 150 ||
        (req.headers.origin && !desktopOrigins.has(req.headers.origin))) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      connections.set(ip, count + 1);
      ws.ip = ip;
      wss.emit('connection', ws);
    });
  });
  wss.on('connection', (ws) => {
    ws.id = randomUUID();
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      leave(ws);
      const remaining = connections.get(ws.ip) - 1;
      if (remaining) connections.set(ws.ip, remaining);
      else connections.delete(ws.ip);
    });
    ws.on('message', (raw, binary) => {
      const now = Date.now();
      if (!ws.messageWindow || ws.messageWindow < now) {
        ws.messageWindow = now + 10_000;
        ws.messages = 0;
      }
      if (binary || ++ws.messages > 150) return ws.close(1008);
      let msg;
      try { msg = JSON.parse(raw); } catch { return ws.close(1007); }
      if (!msg || typeof msg !== 'object') return ws.close(1008);
      if (msg.kind === 'leave') return leave(ws);
      if (msg.kind === 'signal' && ws.room) {
        if (!msg.payload || typeof msg.payload !== 'object') return ws.close(1008);
        if (msg.to === ws.id) return;
        return send(ws.room.members.get(msg.to), { kind: 'signal', id: ws.id, payload: msg.payload });
      }
      if (msg.kind !== 'create' && msg.kind !== 'join') return error(ws, 'Invalid pairing request.');
      if (ws.room) return error(ws, 'End the current session first.');
      if (msg.version !== 2) return error(ws, 'Update EdgeDrop on both computers.');
      if (!gate(ws.ip)) return error(ws, 'Too many pairing attempts. Try again in a minute.');
      const name = typeof msg.name === 'string' ? msg.name.trim() : '';
      if (!name || name.length > 32 || /[\p{C}]/u.test(name)) return error(ws, 'Enter a valid name.');
      ws.name = name;
      if (msg.kind === 'create') {
        let code;
        do { code = String(randomInt(10 ** 8)).padStart(8, '0'); } while (rooms.has(code));
        ws.room = { host: ws, code, until: now + ttl, members: new Map([[ws.id, ws]]) };
        rooms.set(code, ws.room);
        return send(ws, { kind: 'room', code, ttl, host: true });
      }
      const room = typeof msg.code === 'string' && /^\d{8}$/.test(msg.code) && rooms.get(msg.code);
      if (!room || room.until <= now || room.host.readyState !== WebSocket.OPEN) {
        return error(ws, 'That code is invalid or expired.');
      }
      if (room.members.size >= maxMembers) return error(ws, 'This session is full.');
      ws.room = room;
      send(ws, { kind: 'room', host: false });
      for (const member of room.members.values()) {
        send(ws, { kind: 'paired', id: member.id, name: member.name, initiator: false, ice: ice() });
        send(member, { kind: 'paired', id: ws.id, name, initiator: true, ice: ice() });
      }
      room.members.set(ws.id, ws);
    });
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (room.until <= now) {
        rooms.delete(code);
        send(room.host, { kind: 'expired' });
      }
    }
    for (const [ip, entry] of attempts) if (entry.until < now) attempts.delete(ip);
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 15_000).unref();
  server.on('close', () => clearInterval(heartbeat));
  return { server, close: () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    return new Promise((resolve) => server.close(resolve));
  } };
}

if (require.main === module) {
  const { PORT = '8787', HOST = '127.0.0.1', STUN_URL, TURN_URLS, TURN_SECRET, TRUST_PROXY } = process.env;
  const service = createServer({ turnUrls: TURN_URLS?.split(',').map((url) => url.trim()).filter(Boolean),
    turnSecret: TURN_SECRET, stunUrl: STUN_URL, trustProxy: TRUST_PROXY === '1' });
  service.server.listen(Number(PORT), HOST, () => console.log(`Pairing service listening on ${HOST}:${PORT}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close());
}

module.exports = { createServer };
