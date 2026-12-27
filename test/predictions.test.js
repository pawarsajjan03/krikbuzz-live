import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { signToken } from '../src/middleware/auth.js';
import {
  getRunsBucket,
  scoreCompletedOver,
  scorePrediction,
} from '../src/services/predictions.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-only';

describe('Prediction scoring pure functions', () => {
  it('maps total over runs to the right bucket', () => {
    assert.equal(getRunsBucket(0), '0-5');
    assert.equal(getRunsBucket(5), '0-5');
    assert.equal(getRunsBucket(6), '6-10');
    assert.equal(getRunsBucket(10), '6-10');
    assert.equal(getRunsBucket(11), '11+');
  });

  it('awards 10 for exact, 3 for adjacent neighbour, and 0 for opposite ends', () => {
    assert.equal(scorePrediction('0-5', '0-5'), 10);
    assert.equal(scorePrediction('6-10', '6-10'), 10);
    assert.equal(scorePrediction('11+', '11+'), 10);

    assert.equal(scorePrediction('0-5', '6-10'), 3);
    assert.equal(scorePrediction('6-10', '0-5'), 3);
    assert.equal(scorePrediction('6-10', '11+'), 3);
    assert.equal(scorePrediction('11+', '6-10'), 3);

    assert.equal(scorePrediction('0-5', '11+'), 0);
    assert.equal(scorePrediction('11+', '0-5'), 0);
  });
});

describe('Predictions and leaderboard API', () => {
  let httpServer;
  let hub;
  let baseUrl;
  let wsBaseUrl;
  const testMatchId = `pred-match-${Date.now()}`;
  const users = [
    { email: `p1-${Date.now()}@example.com`, name: 'Alice' },
    { email: `p2-${Date.now()}@example.com`, name: 'Bob' },
    { email: `p3-${Date.now()}@example.com`, name: 'Charlie' },
  ];

  before(async () => {
    await initSchema();
    const pool = getPool();

    await pool.query(
      `INSERT INTO matches (id, title, status, current_cycle, current_innings, current_over)
       VALUES ($1, 'Prediction Test Match', 'live', 1, 1, 0)`,
      [testMatchId]
    );

    for (const u of users) {
      const res = await pool.query(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, 'hash', $2, 'fan')
         RETURNING id, email, name, role`,
        [u.email, u.name]
      );
      u.id = res.rows[0].id;
      u.token = signToken(res.rows[0]);
    }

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
    const pool = getPool();
    await pool.query('DELETE FROM matches WHERE id = $1', [testMatchId]);
    await pool.query(
      'DELETE FROM users WHERE email = ANY($1)',
      [users.map((u) => u.email)]
    );
    await closePool();
  });

  it('requires auth (401) and valid bucket (400)', async () => {
    const unauth = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5' }),
    });
    assert.equal(unauth.status, 401);

    const badBucket = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[0].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '99+' }),
    });
    assert.equal(badBucket.status, 400);
  });

  it('accepts prediction for next over, rejects duplicate with 409, and rejects locked/future overs', async () => {
    // Alice predicts over 0 first (for tie-break testing later)
    const first = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[0].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });
    assert.equal(first.status, 201);

    // Duplicate prediction -> 409
    const dup = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[0].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5' }),
    });
    assert.equal(dup.status, 409);

    // Future over 2 while over 0 hasn't started -> rejected
    const future = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[1].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '6-10' }),
    });
    assert.equal(future.status, 400);

    // Bob predicts over 0 (same bucket as Alice, later timestamp) and Charlie predicts 0-5
    const bobRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[1].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });
    assert.equal(bobRes.status, 201);

    const charlieRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[2].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '0-5' }),
    });
    assert.equal(charlieRes.status, 201);

    // Insert 1 ball in over 0 -> over 0 is now started/locked
    await getPool().query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over, ball_in_over,
         batsman, bowler, runs, extras, is_legal, is_wicket
       )
       VALUES ($1, 1, 1, 1, 0, 1, 'Nitin Bhosale', 'Grant Holbrook', 4, 0, true, false)`,
      [testMatchId]
    );

    const locked = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[0].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 0, bucket: '6-10' }),
    });
    assert.equal(locked.status, 400);
  });

  it('counts wides in over runs, avoids double scoring, orders leaderboard, and broadcasts via WS', async () => {
    const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=${testMatchId}&since=1`);
    const wsMessages = [];
    await new Promise((resolve) => {
      ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));
      ws.once('open', resolve);
    });

    // Over 0 currently has 4 runs (seq 1). Add a wide (0 runs + 1 extra) + 5 more legal balls (1 run total):
    // Total = 4 + 1 (wide) + 1 = 6 runs -> bucket '6-10' (without the wide it would be 5 -> '0-5'!)
    const pool = getPool();
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, runs, extras, is_legal, is_wicket)
       VALUES
         ($1, 2, 1, 1, 0, 1, 'Nitin Bhosale', 'Grant Holbrook', 0, 1, false, false),
         ($1, 3, 1, 1, 0, 2, 'Nitin Bhosale', 'Grant Holbrook', 1, 0, true, false),
         ($1, 4, 1, 1, 0, 3, 'Sandeep Kelkar', 'Grant Holbrook', 0, 0, true, false),
         ($1, 5, 1, 1, 0, 4, 'Sandeep Kelkar', 'Grant Holbrook', 0, 0, true, false),
         ($1, 6, 1, 1, 0, 5, 'Sandeep Kelkar', 'Grant Holbrook', 0, 0, true, false),
         ($1, 7, 1, 1, 0, 6, 'Sandeep Kelkar', 'Grant Holbrook', 0, 0, true, false)`,
      [testMatchId]
    );

    const firstScoreCount = await scoreCompletedOver(testMatchId, 1, 1, 0);
    assert.equal(firstScoreCount, 3);

    // Scoring twice must update 0 rows and not double points
    const secondScoreCount = await scoreCompletedOver(testMatchId, 1, 1, 0);
    assert.equal(secondScoreCount, 0);

    // Wait briefly for WS leaderboard message
    await new Promise((r) => setTimeout(r, 100));
    ws.close();

    const lbMsg = wsMessages.find((m) => m.type === 'leaderboard');
    assert.ok(lbMsg);
    assert.equal(lbMsg.matchId, testMatchId);

    // Check REST leaderboard: Alice (10, earlier) -> Bob (10, later) -> Charlie (3)
    const lbRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/leaderboard`);
    assert.equal(lbRes.status, 200);
    const { leaderboard } = await lbRes.json();

    assert.deepEqual(leaderboard, [
      { rank: 1, name: 'Alice', points: 10, predictions: 1 },
      { rank: 2, name: 'Bob', points: 10, predictions: 1 },
      { rank: 3, name: 'Charlie', points: 3, predictions: 1 },
    ]);

    // Unknown match -> 404
    const notFound = await fetch(`${baseUrl}/api/matches/unknown-xyz/leaderboard`);
    assert.equal(notFound.status, 404);
  });

  it('returns next predictable over and user predictions for authenticated fans', async () => {
    const unauthNext = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions/next`);
    assert.equal(unauthNext.status, 401);

    const nextRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions/next`, {
      headers: { Authorization: `Bearer ${users[0].token}` },
    });
    assert.equal(nextRes.status, 200);
    const nextData = await nextRes.json();
    assert.equal(nextData.innings, 1);
    assert.equal(nextData.over, 1);
    assert.equal(nextData.cycle, 1);
    assert.equal(nextData.locked, false);
    assert.equal(nextData.prediction, null);

    const mineRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions/mine`, {
      headers: { Authorization: `Bearer ${users[0].token}` },
    });
    assert.equal(mineRes.status, 200);
    const mineData = await mineRes.json();
    assert.equal(mineData.predictions.length, 1);
    assert.equal(mineData.predictions[0].bucket, '6-10');
    assert.equal(mineData.predictions[0].points_awarded, 10);
    assert.equal(mineData.predictions[0].over, 0);
  });

  it('rejects over index 20 with 409 and returns available:false in the last over', async () => {
    const pool = getPool();

    // Valid middle-over prediction still works (over 1 is currently next unstarted over)
    const middleOk = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[0].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(middleOk.status, 201);

    // Move match into the last over (over index 19, ball 19.1)
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, runs, extras, is_legal, is_wicket)
       VALUES ($1, 100, 1, 1, 19, 1, 'Sandeep Kelkar', 'Grant Holbrook', 1, 0, true, false)`,
      [testMatchId]
    );

    const nextRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions/next`, {
      headers: { Authorization: `Bearer ${users[0].token}` },
    });
    assert.equal(nextRes.status, 200);
    assert.deepEqual(await nextRes.json(), {
      available: false,
      reason: 'innings_ending',
    });

    const over20Res = await fetch(`${baseUrl}/api/matches/${testMatchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${users[0].token}`,
      },
      body: JSON.stringify({ innings: 1, over: 20, bucket: '6-10' }),
    });
    assert.equal(over20Res.status, 409);
    const body = await over20Res.json();
    assert.equal(body.error, 'No more overs in this innings');
  });
});
