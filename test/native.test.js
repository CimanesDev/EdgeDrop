'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const net = require('node:net');
const { spawn, execFile } = require('node:child_process');
const { randomInt } = require('node:crypto');
const { promisify } = require('node:util');
const { crc32, deflateSync } = require('node:zlib');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');
const execute = promisify(execFile);
const powershell = (name, ...args) => execute('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
  '-File', path.join(__dirname, name), ...args]);

function sampleImage() {
  const width = 300;
  const height = 155;
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const lower = y > 98 + Math.cos(x / 32) * 21;
      const upper = y > 71 + Math.sin(x / 43) * 19;
      const sun = (x - 217) ** 2 + (y - 39) ** 2 < 19 ** 2;
      const rgb = lower ? [34, 79, 60] : upper ? [103, 155, 108] : sun ? [236, 186, 100] : [223, 236, 214];
      pixels.set(rgb, y * stride + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const chunk = (type, data) => {
    const name = Buffer.from(type);
    const length = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
    return Buffer.concat([length, name, data, checksum]);
  };
  return Buffer.concat([Buffer.from('89504E470D0A1A0A', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

async function port(candidate = 0) {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.on('error', reject);
    socket.listen(candidate, '127.0.0.1', () => {
      const selected = socket.address().port;
      socket.close(() => resolve(selected));
    });
  });
}

test('three desktops verify, preview an offer, accept while minimized, reveal and decline',
  { timeout: 80_000 }, async (t) => {
    const root = await fs.mkdtemp(path.join(__dirname, 'desktop-run-native-'));
    const processes = [];
    const browsers = [];
    t.after(async () => {
      for (const browser of browsers) await browser.close().catch(() => {});
      for (const child of processes) if (child.exitCode === null) child.kill();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    });
    const exe = process.env.EDGEDROP_EXE ||
      path.resolve(__dirname, '../native/target/release/edgedrop.exe');
    const sample = path.join(root, 'class-project.png');
    const bytes = sampleImage();
    const demoPort = await port(randomInt(22000, 27000));
    const custom = path.join(root, 'project-files');
    await fs.mkdir(custom);
    await fs.writeFile(sample, bytes);
    async function launch(name, args = []) {
      const debugPort = await port();
      const child = spawn(exe, args, { env: { ...process.env,
        EDGEDROP_DATA_DIR: root,
        EDGEDROP_DEMO_PORT: String(demoPort),
        EDGEDROP_LAN: '0',
        ...(process.env.EDGEDROP_TEST_QA ? { EDGEDROP_QA_SEND_FILE: sample, EDGEDROP_QA_SAVE_FOLDER: custom } : {}),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}`
      } });
      processes.push(child);
      let browser;
      for (let attempt = 0; attempt < 50; attempt++) {
        try {
          const endpoint = await fetch(`http://127.0.0.1:${debugPort}/json/version`).then((r) => r.json());
          browser = await chromium.connectOverCDP(endpoint.webSocketDebuggerUrl);
          break;
        } catch { await delay(150); }
      }
      if (!browser) throw Error(`Could not attach to ${name} WebView2`);
      browsers.push(browser);
      let page;
      for (let attempt = 0; attempt < 50; attempt++) {
        page = browser.contexts()[0].pages().find((p) => /tauri\.localhost\/(?:index\.html)?$/.test(p.url()));
        if (page) break;
        await delay(100);
      }
      assert.ok(page, `native window loaded: ${browser.contexts()[0].pages().map((p) => p.url()).join(', ')}`);
      page.on('pageerror', (error) => console.error(error));
      page.on('console', (msg) => { if (msg.type() === 'error') console.log(msg.text()); });
      await page.locator('#name').fill(name);
      await page.waitForFunction((port) => document.querySelector('#endpoint').dataset.port === String(port), demoPort);
      return { page, browser, pid: child.pid };
    }
    const mia = await launch('Mia');
    const alex = await launch('Alex', ['--demo-peer']);
    const noor = await launch('Noor', ['--demo-peer=2']);
    if (process.env.EDGEDROP_SETUP_SCREENSHOT) await mia.page.screenshot({ path: process.env.EDGEDROP_SETUP_SCREENSHOT });
    await mia.page.locator('#host').click();
    try { await mia.page.locator('#roomCode').waitFor({ timeout: 10_000 }); }
    catch (error) { console.error(await mia.page.locator('#feedback').textContent()); throw error; }
    const code = await mia.page.locator('#roomCode').textContent();
    if (process.env.EDGEDROP_SOLO_SCREENSHOT) {
      await delay(900);
      await mia.page.screenshot({ path: process.env.EDGEDROP_SOLO_SCREENSHOT });
    }
    async function join(client) {
      await client.page.locator('#modeJoin').click();
      await client.page.locator('#code').fill(code);
      await client.page.locator('#join').click();
    }
    // Everyone in the group compares one code; each person confirms once for all new links.
    async function verify(clients) {
      for (const client of clients) {
        await client.page.waitForFunction(() => !document.querySelector('#verify').hidden &&
          !document.querySelector('#confirm').disabled, null, { timeout: 15_000 });
      }
      const codes = await Promise.all(clients.map((client) => client.page.locator('#verifyCode').textContent()));
      assert.match(codes[0], /^[0-9A-F]{8}$/);
      for (const code of codes) assert.equal(code, codes[0]);
      if (process.env.EDGEDROP_VERIFY_SCREENSHOT && clients.length === 3) {
        await delay(900);
        await clients[0].page.screenshot({ path: process.env.EDGEDROP_VERIFY_SCREENSHOT });
      }
      for (const client of clients) await client.page.locator('#confirm').click();
      for (const client of clients) {
        await client.page.waitForFunction((count) =>
          document.querySelectorAll('.person[data-state="ready"]').length === count, clients.length - 1, { timeout: 15_000 });
      }
    }
    await join(alex);
    await verify([mia, alex]);
    await join(noor);
    await verify([mia, alex, noor]);
    // Seat Noor on Mia's right and Alex on her left.
    const seatOf = (name) => mia.page.locator(`.person[data-name="${name}"]`)
      .evaluate((card) => card.closest('.lane').dataset.side);
    for (const [name, side] of [['Alex', 'left'], ['Noor', 'right']]) {
      if (await seatOf(name) !== side) await mia.page.locator(`.person[data-name="${name}"] .person-move`).click();
      await mia.page.waitForFunction(([n, s]) =>
        document.querySelector(`.person[data-name="${n}"]`)?.closest('.lane').dataset.side === s, [name, side]);
    }
    if (process.env.EDGEDROP_TEST_QA) {
      await noor.page.locator('#changeFolder').click();
      await noor.page.getByText(custom, { exact: true }).waitFor();
      await powershell('native-window.ps1', String(noor.pid), 'Minimize');
      await powershell('native-window.ps1', String(noor.pid), 'Minimized');
    }
    let edge;
    for (const page of mia.browser.contexts()[0].pages().filter((p) => p.url().endsWith('/edge.html'))) {
      if (await page.evaluate(() => document.body.dataset.side) === 'right') edge = page;
    }
    assert.ok(edge, 'right edge window');
    await edge.locator('.edge-name', { hasText: 'Noor' }).waitFor({ state: 'attached' });
    assert.equal(await edge.locator('.edge-slot').count(), 1);
    assert.equal(await edge.locator('.edge-card').evaluate((element) => getComputedStyle(element).opacity), '0');
    const { x, y } = await mia.page.evaluate(() => ({
      x: Math.round((screen.availLeft + screen.availWidth - 12) * devicePixelRatio),
      y: Math.round((screen.availTop + screen.availHeight / 2) * devicePixelRatio)
    }));
    const picker = process.env.EDGEDROP_TEST_PICKER;
    const qa = process.env.EDGEDROP_TEST_QA;
    const sendToNoor = mia.page.locator('.person[data-name="Noor"] .person-send');
    if (picker || qa) await sendToNoor.click();
    if (qa) await edge.locator('.edge-slot.hot .edge-card').waitFor({ state: 'attached', timeout: 5_000 });
    if (qa && process.env.EDGEDROP_EDGE_SCREENSHOT) {
      await edge.locator('.edge-slot.hot .edge-card').screenshot({ path: process.env.EDGEDROP_EDGE_SCREENSHOT });
    }
    if (!qa) {
      const helper = picker ? ['native-picker.ps1', sample] : ['native-drag.ps1', sample, path.join(root, 'drop-result'), x, y];
      const drag = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
        '-File', path.resolve(__dirname, helper[0]), ...helper.slice(1)]);
      processes.push(drag);
      drag.stderr.on('data', (data) => process.stderr.write(data));
    }
    try {
      await noor.page.locator('#accept').waitFor({ timeout: 7_000 });
    } catch (error) {
      console.error('Offer missing', await mia.page.locator('#feedback').textContent());
      throw error;
    }
    assert.equal(await alex.page.locator('#accept').isVisible(), false);
    const notice = noor.browser.contexts()[0].pages().find((p) => p.url().endsWith('/notice.html'));
    await notice.getByText('File from Mia', { exact: true }).waitFor();
    await notice.getByText('class-project.png', { exact: true }).waitFor();
    await notice.waitForFunction(() => document.querySelector('#noticeImage').naturalWidth === 240);
    await noor.page.waitForFunction(() => document.querySelector('#rxImage').naturalWidth === 240);
    if (process.env.EDGEDROP_NOTICE_SCREENSHOT) {
      await notice.locator('.action-toast').screenshot({ path: process.env.EDGEDROP_NOTICE_SCREENSHOT });
    }
    for (const client of [mia, noor]) {
      await client.page.evaluate(() => {
        for (const key of ['read', 'write', 'receive', 'finish']) {
          const original = window.edgeDrop[key];
          window.edgeDrop[key] = async (...args) => {
            try { return await original(...args); }
            catch (error) { console.error(key + ': ' + error.message); throw error; }
          };
        }
      });
    }
    await notice.locator('#acceptNotice').click();
    try {
      await mia.page.getByText('Sent class-project.png', { exact: true }).waitFor({ timeout: 12_000 });
    } catch (error) {
      for (const client of [mia, noor]) {
        console.error(await client.page.locator('#feedback').textContent(),
          await client.page.locator('#txText').textContent(), await client.page.locator('#rxText').textContent());
      }
      throw error;
    }
    const savedFolder = process.env.EDGEDROP_TEST_QA ? custom : path.join(root, 'received', 'Fling Demo 2');
    const saved = path.join(savedFolder, 'class-project.png');
    assert.deepEqual(await fs.readFile(saved), bytes);
    await noor.page.getByText('Saved class-project.png', { exact: true }).first().waitFor();
    assert.equal(await noor.page.locator('#savedPath').textContent(), savedFolder);
    if (process.env.EDGEDROP_TEST_QA) {
      assert.equal(JSON.parse(await fs.readFile(path.join(root, 'profiles', 'demo-2', 'edgedrop-save-folder.json'), 'utf8')), savedFolder);
    }
    assert.equal(await edge.locator('.edge-card').evaluate((element) => getComputedStyle(element).opacity), '0');
    // Links arrive at once, show a card, and join the Received list with who sent them.
    await mia.page.evaluate(() => {
      const noorId = document.querySelector('.person[data-name="Noor"]').dataset.person;
      group.offer({ recipient: noorId, files: [], link: { url: 'https://example.com/notes', title: 'Class notes' } });
    });
    await noor.page.locator('#linkCard').waitFor();
    assert.equal(await noor.page.locator('#linkTitle').textContent(), 'Class notes');
    await notice.getByText('Link from Mia', { exact: true }).waitFor();
    await notice.locator('#dismiss').click();
    await noor.page.locator('#tabLibrary').click();
    await noor.page.locator('.link-card', { hasText: 'Class notes' }).waitFor();
    assert.equal(await noor.page.locator('.file-card:not(.link-card) .card-from').first().textContent(), 'From Mia');
    await noor.page.locator('#tabShare').click();
    if (qa) {
      await powershell('native-window.ps1', String(noor.pid), 'Minimized');
      await powershell('native-window.ps1', String(noor.pid), 'Restore');
      await noor.page.locator('#showSaved').click();
      await powershell('native-explorer.ps1', saved);
      await sendToNoor.click();
      await noor.page.locator('#accept').waitFor();
      await notice.locator('#declineNotice').click();
      await mia.page.getByText('Noor declined or cancelled class-project.png.', {exact:true}).waitFor();
      assert.deepEqual(await fs.readdir(savedFolder), ['class-project.png']);
    }
    if (process.env.EDGEDROP_CONNECTED_SCREENSHOT) {
      await delay(5800);
      await noor.page.screenshot({ path: process.env.EDGEDROP_CONNECTED_SCREENSHOT });
    }
    if (process.env.EDGEDROP_LIBRARY_SCREENSHOT) {
      await noor.page.locator('#tabLibrary').click();
      await delay(900);
      await noor.page.screenshot({ path: process.env.EDGEDROP_LIBRARY_SCREENSHOT });
    }
  });
