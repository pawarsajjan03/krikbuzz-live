import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { signToken } from '../src/middleware/auth.js';
import { buildMatchFacts } from '../src/services/ask.js';
import { generateNextBall } from '../src/services/simulator.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-only';

describe('Live scoreboard, predictions, and ask sync', () => {
  let httpServer;
  let hub;
  let baseUrl;
  let wsBaseUrl;
  const matchId = `sync-match-${Date.now()}`;
  const userEmail = `syncfan-${Date.now()}@example.com`;
  let userId;
  let userToken;

  before(async () => {
    await initSchema();
    const pool = getPool();

    await pool.query(
      `INSERT INTO matches (id, title, status, current_cycle, current_innings, current_over)
       VALUES ($1, 'Sync Test Match', 'live', 1, 1, 0)`,
      [matchId]
    );

    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, 'hash', 'SyncFan', 'fan')
       RETURNING id, email, name, role`,
      [userEmail]
    );
    userId = uRes.rows[0].id;
    userToken = signToken(uRes.rows[0]);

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
    await pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await closePool();
  });

  it('keeps WS score, GET /api/matches, and /ask facts in sync across innings change', async () => {
    const pool = getPool();

    // Seed innings 1 with 20 runs and 10 wickets (target = 21) so the 3 simulated innings 2 balls stay in the chase
    const values = [];
    const params = [matchId];
    for (let i = 1; i <= 5; i += 1) {
      values.push(`($1, ${i}, 1, 1, 0, ${i}, 'Kabir Nair', 'Vikram Rathore', 'Bhopal Blazers', 4, 0, true, false)`);
    }
    for (let i = 6; i <= 15; i += 1) {
      values.push(`($1, ${i}, 1, 1, ${Math.floor((i - 1) / 6)}, ${((i - 1) % 6) + 1}, 'Kabir Nair', 'Vikram Rathore', 'Bhopal Blazers', 0, 0, true, true)`);
    }
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, batting_team, runs, extras, is_legal, is_wicket)
       VALUES ${values.join(', ')}`,
      params
    );
    await pool.query('UPDATE matches SET last_seq = 15 WHERE id = $1', [matchId]);

    const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=${matchId}&since=15`);
    const wsMessages = [];
    await new Promise((resolve) => {
      ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));
      ws.once('open', resolve);
    });

    // Simulate 3 balls in innings 2
    await generateNextBall(matchId);
    await generateNextBall(matchId);
    await generateNextBall(matchId);

    await new Promise((r) => setTimeout(r, 100));
    ws.close();

    const scoreMsgs = wsMessages.filter((m) => m.type === 'score');
    assert.ok(scoreMsgs.length >= 3);
    const lastWsScore = scoreMsgs[scoreMsgs.length - 1];

    const matchesRes = await fetch(`${baseUrl}/api/matches`);
    assert.equal(matchesRes.status, 200);
    const { matches } = await matchesRes.json();
    const match = matches.find((m) => m.id === matchId);
    assert.ok(match);

    const facts = await buildMatchFacts(matchId, 'What is the score?');

    assert.equal(lastWsScore.innings, 2);
    assert.equal(match.score.innings, lastWsScore.innings);
    assert.equal(match.score.cycle, lastWsScore.cycle);
    assert.equal(match.score.runs, lastWsScore.runs);
    assert.equal(match.score.wickets, lastWsScore.wickets);
    assert.equal(match.score.overs, lastWsScore.overs);

    assert.equal(facts.score.innings, lastWsScore.innings);
    assert.equal(facts.score.cycle, lastWsScore.cycle);
    assert.equal(facts.score.runs, lastWsScore.runs);
    assert.equal(facts.score.wickets, lastWsScore.wickets);
    assert.equal(facts.score.overs, lastWsScore.overs);
  });

  it('syncs cycle across scoreboard, ask, and predictions when a new cycle starts at innings 1 over 0', async () => {
    const pool = getPool();

    // Finish innings 2 of cycle 1 with 10 wickets (after existing seq 11..13)
    const maxSeqRes = await pool.query(
      'SELECT COALESCE(MAX(seq), 0)::int AS max_seq FROM balls WHERE match_id = $1',
      [matchId]
    );
    let seq = maxSeqRes.rows[0].max_seq;
    const values = [];
    for (let i = 1; i <= 10; i += 1) {
      seq += 1;
      values.push(`($1, ${seq}, 1, 2, ${Math.floor((i - 1) / 6) + 1}, ${((i - 1) % 6) + 1}, 'Arjun Malhotra', 'Ishaan Menon', 'Jaipur Thunder', 0, 0, true, true)`);
    }
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, batting_team, runs, extras, is_legal, is_wicket)
       VALUES ${values.join(', ')}`,
      [matchId]
    );
    await pool.query('UPDATE matches SET last_seq = $2 WHERE id = $1', [matchId, seq]);

    // Next simulated ball starts cycle 2, innings 1, over 0
    const firstCycle2Ball = await generateNextBall(matchId);
    assert.equal(firstCycle2Ball.cycle, 2);
    assert.equal(firstCycle2Ball.innings, 1);
    assert.equal(firstCycle2Ball.over, 0);

    const [matchesRes, facts, nextPredRes] = await Promise.all([
      fetch(`${baseUrl}/api/matches`).then((r) => r.json()),
      buildMatchFacts(matchId, 'What is the score?'),
      fetch(`${baseUrl}/api/matches/${matchId}/predictions/next`, {
        headers: { Authorization: `Bearer ${userToken}` },
      }).then((r) => r.json()),
    ]);

    const match = matchesRes.matches.find((m) => m.id === matchId);
    assert.equal(match.score.cycle, 2);
    assert.equal(match.score.innings, 1);
    assert.equal(facts.score.cycle, 2);
    assert.equal(facts.score.innings, 1);
    assert.equal(nextPredRes.cycle, 2);
    assert.equal(nextPredRes.innings, 1);
    assert.equal(nextPredRes.over, 1);

    // Predict once for cycle 2, innings 1, over 1 -> 201
    const pred1 = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '6-10' }),
    });
    assert.equal(pred1.status, 201);

    // Predict a second time for same over in cycle 2 -> 409
    const pred2 = await fetch(`${baseUrl}/api/matches/${matchId}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({ innings: 1, over: 1, bucket: '0-5' }),
    });
    assert.equal(pred2.status, 409);
  });
});
