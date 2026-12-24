import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { generateNextBall } from '../src/services/simulator.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

function waitForCount(messages, count, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (messages.length >= count) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for ${count} messages (got ${messages.length})`));
      }
    }, 20);
  });
}

describe('WebSocket hub with replay', () => {
  let httpServer;
  let hub;
  let wsBaseUrl;
  const testMatchId = `ws-match-${Date.now()}`;

  before(async () => {
    await initSchema();
    await getPool().query(
      `INSERT INTO matches (id, title, status, current_innings, current_over)
       VALUES ($1, 'WS Test Match', 'live', 1, 0)`,
      [testMatchId]
    );

    const app = createApp();
    httpServer = http.createServer(app);
    hub = attachWebSocketHub(httpServer);

    await new Promise((resolve) => {
      httpServer.listen(0, () => {
        const { port } = httpServer.address();
        wsBaseUrl = `ws://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await hub.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await getPool().query('DELETE FROM matches WHERE id = $1', [testMatchId]);
    await closePool();
  });

  it('rejects unknown matchId with close code 4004', async () => {
    const result = await new Promise((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=unknown-match`);
      ws.on('close', (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });
    assert.equal(result.code, 4004);
    assert.match(result.reason, /Unknown matchId/);
  });

  it('replays missed balls in order on reconnect before live balls without duplicates', async () => {
    // Emit initial 2 balls before connecting
    await generateNextBall(testMatchId); // seq 1
    await generateNextBall(testMatchId); // seq 2

    // Connect with since=1 -> should get hello + seq 2 only
    const first = await connectWs(`${wsBaseUrl}/ws?matchId=${testMatchId}&since=1`);
    await waitForCount(first.messages, 2);
    assert.equal(first.messages[0].type, 'hello');
    assert.equal(first.messages[0].matchId, testMatchId);
    assert.equal(first.messages[1].type, 'ball');
    assert.equal(first.messages[1].seq, 2);

    const lastSeenSeq = first.messages[1].seq;
    first.ws.close();

    // Client misses 3 balls while disconnected
    await generateNextBall(testMatchId); // seq 3
    await generateNextBall(testMatchId); // seq 4
    await generateNextBall(testMatchId); // seq 5

    // Reconnect with since=2 -> should get hello + 3, 4, 5, then live 6
    const second = await connectWs(
      `${wsBaseUrl}/ws?matchId=${testMatchId}&since=${lastSeenSeq}`
    );
    await waitForCount(second.messages, 4);

    // Emit a live ball while connected
    await generateNextBall(testMatchId); // seq 6
    await waitForCount(second.messages, 5);

    second.ws.close();

    const seqs = second.messages
      .filter((m) => m.type === 'ball')
      .map((m) => m.seq);

    assert.deepEqual(seqs, [3, 4, 5, 6]);
  });
});
