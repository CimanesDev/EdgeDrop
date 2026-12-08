'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createServer } = require('../server');
const { Storage, validName, LIMIT } = require('../storage');

test('rejects paths, alternate streams, devices, controls and oversize files', async () => {
  for (const name of ['../report', 'file:stream', 'folder\\file', 'aux.txt', 'LPT².txt', 'file.', 'report\u202e.txt']) {
    assert.equal(validName(name), false, name);
  }
  assert.equal(validName('project report.pptx'), true);
  await assert.rejects(new Storage('').receive('big.bin', LIMIT + 1));
});

test('copies verified data without overwriting and removes corrupt or cancelled partials', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edgedrop-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const storage = new Storage(dir);
  const bytes = Buffer.from('slides');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const existing = path.join(dir, 'report.txt');
  await fs.writeFile(existing, 'first');
  const rx = await storage.receive('report.txt', bytes.length);
  await storage.write(rx, bytes);
  const saved = await storage.finish(rx, digest);
  await storage.dispose(rx);
  assert.equal(path.basename(saved), 'report (1).txt');
  assert.deepEqual(await fs.readFile(saved), bytes);
  assert.equal(await fs.readFile(existing, 'utf8'), 'first');
  if (process.platform === 'win32') assert.match(await fs.readFile(saved + ':Zone.Identifier', 'utf8'), /ZoneId=3/);
  const corrupt = await storage.receive('corrupt.txt', bytes.length);
  await storage.write(corrupt, bytes);
  await assert.rejects(storage.finish(corrupt, 'invalid'));
  await storage.dispose(corrupt);
  const cancelled = await storage.receive('cancelled.txt', bytes.length);
  await storage.write(cancelled, bytes.subarray(0, 2));
  await storage.dispose(cancelled);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['report (1).txt', 'report.txt']);
});

test('admits a group and forwards targeted signaling only within that room', async (t) => {
  const service = createServer();
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.close());
  const url = `ws://127.0.0.1:${service.server.address().port}/pair`;
  async function connect() {
    const socket = new WebSocket(url, { origin: 'http://tauri.localhost' });
    await once(socket, 'open');
    const queue = [];
    let waiting;
    socket.on('message', (message) => {
      const parsed = JSON.parse(message);
      if (waiting) { const resolve = waiting; waiting = undefined; resolve(parsed); }
      else queue.push(parsed);
    });
    return {
      send: (message) => socket.send(JSON.stringify({ version: 2, ...message })),
      next: () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => { waiting = resolve; }),
      queue
    };
  }
  const [a, b, other] = await Promise.all([connect(), connect(), connect()]);
  const codeEvent = a.next();
  a.send({ kind: 'create', name: 'Alex' });
  const { code } = await codeEvent;
  assert.match(code, /^\d{8}$/);
  b.send({ kind: 'join', code, name: 'Mia' });
  assert.equal((await b.next()).kind, 'room');
  const [host, guest] = await Promise.all([a.next(), b.next()]);
  assert.deepEqual([host.name, guest.name], ['Mia', 'Alex']);
  other.send({ kind: 'join', code, name: 'Third' });
  assert.equal((await other.next()).kind, 'room');
  const [aNew, bNew, thirdFirst, thirdSecond] = [await a.next(), await b.next(), await other.next(), await other.next()];
  assert.equal(aNew.name, 'Third');
  assert.equal(aNew.id, bNew.id);
  assert.deepEqual([thirdFirst.name, thirdSecond.name].sort(), ['Alex', 'Mia']);
  const outsider = await connect();
  outsider.send({ kind: 'signal', to: host.id, payload: { candidate: 'untrusted' } });
  const signal = b.next();
  a.send({ kind: 'signal', to: host.id, payload: { candidate: { candidate: 'test' } } });
  assert.deepEqual((await signal).payload, { candidate: { candidate: 'test' } });
  assert.equal(other.queue.length, 0);
  const left = a.next();
  b.send({ kind: 'leave' });
  assert.deepEqual(await left, { kind: 'left', id: host.id });
  a.send({ kind: 'leave' });
  assert.equal((await other.next()).kind, 'left');
  assert.equal((await other.next()).kind, 'closed');
});
