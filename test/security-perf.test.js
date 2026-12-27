import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import { createTtlCache } from '../src/services/ttlCache.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-only';

describe('Security & performance hardening', () => {
  let httpServer;
  let hub;
  let baseUrl;
  let wsBaseUrl;

  before(async () => {
    await initSchema();
    await ensureDemoMatch();

    const app = createApp();
    httpServer = http.createServer(app);
    hub = attachWebSocketHub(httpServer, { maxPerIp: 2, maxTotal: 2 });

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

  it('sets security headers and has no inline scripts/styles in index.html', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /connect-src 'self' ws: wss:/);

    const html = fs.readFileSync('public/index.html', 'utf8');
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'Found inline <script>');
    assert.ok(!/<style\b/i.test(html), 'Found inline <style>');
  });

  it('rejects malformed JSON with 400 and bodies over 10kb with 413', async () => {
    const badJson = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJson.status, 400);

    const tooBig = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@test.invalid', password: 'x'.repeat(11_000) }),
    });
    assert.equal(tooBig.status, 413);
  });

  it('gzip-compresses static HTML and JSON when Accept-Encoding: gzip is sent', async () => {
    const rawRes = await new Promise((resolve, reject) => {
      http.get(
        `${baseUrl}/`,
        { headers: { 'Accept-Encoding': 'gzip' } },
        (res) => {
          res.resume();
          resolve(res);
        }
      ).on('error', reject);
    });
    assert.equal(rawRes.headers['content-encoding'], 'gzip');
  });

  it('rate limits failed logins (10 / 15m) with 429 and Retry-After', async () => {
    const email = `rl-${Date.now()}@test.invalid`;
    for (let i = 0; i < 10; i += 1) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'wrongpassword' }),
      });
      assert.equal(r.status, 401);
    }

    const blocked = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'wrongpassword' }),
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  });

  it('enforces WebSocket per-IP cap and ignores invalid token query params', async () => {
    const openWs = (suffix = '') =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=9999999${suffix}`);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });

    // Invalid token must not prevent read-only WS access
    const ws1 = await openWs('&token=expired.bad.token');
    const ws2 = await openWs();

    const thirdCloseCode = await new Promise((resolve) => {
      const ws3 = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=9999999`);
      ws3.on('close', (code) => resolve(code));
    });
    assert.equal(thirdCloseCode, 1013);

    ws1.close();
    ws2.close();
  });

  it('caches values for 1 second with createTtlCache and serves rapid /matches & /leaderboard', async () => {
    const cache = createTtlCache(1000);
    cache.set('k', { ok: true }, 100);
    assert.deepEqual(cache.get('k', 500), { ok: true });
    assert.equal(cache.get('k', 1200), undefined);

    const [m1, m2, l1, l2] = await Promise.all([
      fetch(`${baseUrl}/api/matches`),
      fetch(`${baseUrl}/api/matches`),
      fetch(`${baseUrl}/api/matches/demo/leaderboard`),
      fetch(`${baseUrl}/api/matches/demo/leaderboard`),
    ]);
    assert.equal(m1.status, 200);
    assert.equal(m2.status, 200);
    assert.equal(l1.status, 200);
    assert.equal(l2.status, 200);
  });

  it('creates required indexes on balls, predictions, and chat_messages', async () => {
    const res = await getPool().query(
      `SELECT indexname
       FROM pg_indexes
       WHERE tablename IN ('balls', 'predictions', 'chat_messages')`
    );
    const names = new Set(res.rows.map((r) => r.indexname));
    assert.ok(names.has('balls_match_id_seq_key'));
    assert.ok(names.has('idx_balls_match_cycle_innings_over'));
    assert.ok(names.has('idx_predictions_match_cycle_innings_over'));
    assert.ok(names.has('idx_chat_messages_match_created'));
  });
});
