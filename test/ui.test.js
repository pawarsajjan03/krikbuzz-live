import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { closePool, initSchema } from '../src/db/pool.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Web UI static serving and core endpoints', () => {
  let httpServer;
  let hub;
  let baseUrl;
  let wsBaseUrl;

  before(async () => {
    await initSchema();
    await ensureDemoMatch();

    const app = createApp();
    httpServer = http.createServer(app);
    hub = attachWebSocketHub(httpServer);

    await new Promise((resolve) => {
      httpServer.listen(0, () => {
        const { port } = httpServer.address();
        baseUrl = `http://127.0.0.1:${port}`;
        wsBaseUrl = `ws://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await hub.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await closePool();
  });

  it('GET / returns 200 HTML', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const html = await res.text();
    assert.match(html, /Krikbuzz Live/);
  });

  it('GET /api/health still returns 200 { status: "ok" }', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  it('GET /version.json returns version string with no-store', async () => {
    const res = await fetch(`${baseUrl}/version.json`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') || '', /no-store/);
    const data = await res.json();
    assert.equal(typeof data.version, 'string');
    assert.ok(data.version.length > 0);
  });

  it('/ws accepts WebSocket connections on demo match', async () => {
    const firstMsg = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=9999999`);
      ws.once('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        ws.close();
        resolve(msg);
      });
      ws.once('error', reject);
    });
    assert.equal(firstMsg.type, 'hello');
    assert.equal(firstMsg.matchId, 'demo');
  });
});
