'use strict';
// Boots the real server on a free port with throwaway data/media directories
// and drives it over HTTP and WebSocket, so express, multer and ws are all
// exercised.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().on('error', reject);
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function nextMessage(ws, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no ' + type + ' message')), 5000);
    const onMessage = (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type !== type) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    };
    ws.on('message', onMessage);
  });
}

test('server serves pages, handles media and relays state', { timeout: 30000 }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mapper-'));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(tmp, 'data'), MEDIA_DIR: path.join(tmp, 'media') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const sockets = [];
  t.after(async () => {
    sockets.forEach((s) => s.terminate());
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    child.once('exit', (code) => reject(new Error('server exited ' + code)));
  });

  for (const p of ['/', '/output.html', '/app.js', '/homography.js']) {
    assert.strictEqual((await fetch(base + p)).status, 200, p);
  }
  assert.deepStrictEqual((await (await fetch(base + '/api/state')).json()).windows, []);

  // upload, list, range request, reject, delete
  const upload = (name) => {
    const form = new FormData();
    form.append('files', new Blob(['0123456789']), name);
    return fetch(base + '/api/media', { method: 'POST', body: form });
  };
  const ok = await upload('clip.mp4');
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual((await ok.json()).map((m) => [m.name, m.size]), [['clip.mp4', 10]]);

  const range = await fetch(base + '/media/clip.mp4', { headers: { Range: 'bytes=2-5' } });
  assert.strictEqual(range.status, 206);
  assert.strictEqual(await range.text(), '2345');

  const rejected = await upload('notes.txt');
  assert.strictEqual(rejected.status, 400);
  assert.match((await rejected.json()).error, /Unsupported file type/);

  const deleted = await fetch(base + '/api/media/clip.mp4', { method: 'DELETE' });
  assert.deepStrictEqual(await deleted.json(), []);

  // websocket: hello, then a change from one client reaches the other
  const connect = async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    sockets.push(ws);
    await nextMessage(ws, 'hello');
    return ws;
  };
  const a = await connect();
  const b = await connect();
  const relayed = nextMessage(b, 'windows');
  a.send(JSON.stringify({ type: 'addWindow', window: { name: 'Smoke' } }));
  assert.strictEqual((await relayed).windows[0].name, 'Smoke');

  assert.strictEqual((await (await fetch(base + '/api/blackout/on')).json()).blackout, true);
  const state = await (await fetch(base + '/api/state')).json();
  assert.strictEqual(state.windows.length, 1);
  assert.strictEqual(state.blackout, true);
});
