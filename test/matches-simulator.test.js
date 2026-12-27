import 'dotenv/config';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { matchEvents } from '../src/events/matchEvents.js';
import { signToken } from '../src/middleware/auth.js';
import { computeScoreboard } from '../src/services/scoreboard.js';
import { ensureDemoMatch, generateNextBall } from '../src/services/simulator.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-only';

describe('Scoreboard pure function', () => {
  it('returns zeroed scoreboard for empty balls', () => {
    assert.deepEqual(computeScoreboard([]), {
      cycle: 1,
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      runRate: 0,
    });
  });

  it('counts legal balls only for overs and run rate, while including extras in runs', () => {
    const balls = [
      { innings: 1, runs: 4, extras: 0, is_legal: true, is_wicket: false },
      { innings: 1, runs: 0, extras: 1, is_legal: false, is_wicket: false }, // wide
      { innings: 1, runs: 1, extras: 1, is_legal: false, is_wicket: false }, // no-ball + 1
      { innings: 1, runs: 0, extras: 0, is_legal: true, is_wicket: true },  // wicket
      { innings: 1, runs: 6, extras: 0, is_legal: true, is_wicket: false },
    ];
    // Total runs = 4 + 1 + 2 + 0 + 6 = 13; legal balls = 3 => 0.3 overs (0.5 decimal) => RR = 26
    assert.deepEqual(computeScoreboard(balls), {
      cycle: 1,
      innings: 1,
      runs: 13,
      wickets: 1,
      legalBalls: 3,
      overs: '0.3',
      runRate: 26,
    });
  });

  it('scores only the current contiguous innings across fresh cycles', () => {
    const balls = [
      { innings: 1, runs: 4, extras: 0, is_legal: true, is_wicket: false },
      { innings: 2, runs: 6, extras: 0, is_legal: true, is_wicket: false },
      { innings: 1, runs: 2, extras: 0, is_legal: true, is_wicket: false },
    ];
    assert.deepEqual(computeScoreboard(balls), {
      cycle: 1,
      innings: 1,
      runs: 2,
      wickets: 0,
      legalBalls: 1,
      overs: '0.1',
      runRate: 12,
    });
  });
});

describe('Matches, balls, and simulator API', () => {
  let server;
  let baseUrl;
  const testMatchId = `test-match-${Date.now()}`;
  const fanToken = signToken({
    id: '00000000-0000-0000-0000-000000000001',
    email: 'fan@test.invalid',
    name: 'Fan',
    role: 'fan',
  });
  const adminToken = signToken({
    id: '00000000-0000-0000-0000-000000000002',
    email: 'admin@test.invalid',
    name: 'Admin',
    role: 'admin',
  });

  before(async () => {
    await initSchema();
    await ensureDemoMatch();
    await getPool().query(
      `INSERT INTO matches (id, title, status, current_innings, current_over)
       VALUES ($1, 'Test Match', 'live', 1, 0)`,
      [testMatchId]
    );

    const app = createApp();
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await getPool().query('DELETE FROM matches WHERE id = $1', [testMatchId]);
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  });

  it('GET /api/matches lists matches including demo with scoreboard', async () => {
    const res = await fetch(`${baseUrl}/api/matches`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.matches));
    const demo = data.matches.find((m) => m.id === 'demo');
    assert.ok(demo);
    assert.ok(demo.score);
  });

  it('GET /api/matches/:id/balls returns 404 for unknown match', async () => {
    const res = await fetch(`${baseUrl}/api/matches/does-not-exist/balls`);
    assert.equal(res.status, 404);
  });

  it('POST /api/matches/:id/simulate enforces auth (401) and admin role (403)', async () => {
    const unauth = await fetch(`${baseUrl}/api/matches/${testMatchId}/simulate`, {
      method: 'POST',
    });
    assert.equal(unauth.status, 401);

    const fanRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    assert.equal(fanRes.status, 403);
  });

  it('POST /api/matches/:id/simulate works for admin and emits ball event', async () => {
    let emittedBall = null;
    const onBall = (ball) => {
      if (ball.matchId === testMatchId) {
        emittedBall = ball;
      }
    };
    matchEvents.on('ball', onBall);

    try {
      const res = await fetch(`${baseUrl}/api/matches/${testMatchId}/simulate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.status, 'ok');
      assert.equal(data.ball.seq, 1);
      assert.equal(emittedBall?.seq, 1);
    } finally {
      matchEvents.off('ball', onBall);
    }
  });

  it('concurrent ball generation produces gap-free seq and since filter returns seq > since', async () => {
    await Promise.all([
      generateNextBall(testMatchId),
      generateNextBall(testMatchId),
      generateNextBall(testMatchId),
      generateNextBall(testMatchId),
    ]);

    const allRes = await fetch(`${baseUrl}/api/matches/${testMatchId}/balls`);
    assert.equal(allRes.status, 200);
    const allData = await allRes.json();
    assert.deepEqual(
      allData.balls.map((b) => b.seq),
      [1, 2, 3, 4, 5]
    );

    const sinceRes = await fetch(
      `${baseUrl}/api/matches/${testMatchId}/balls?since=2`
    );
    assert.equal(sinceRes.status, 200);
    const sinceData = await sinceRes.json();
    assert.deepEqual(
      sinceData.balls.map((b) => b.seq),
      [3, 4, 5]
    );

    const lastRes = await fetch(
      `${baseUrl}/api/matches/${testMatchId}/balls?last=2`
    );
    assert.equal(lastRes.status, 200);
    const lastData = await lastRes.json();
    assert.deepEqual(
      lastData.balls.map((b) => b.seq),
      [4, 5]
    );

    const badLast = await fetch(
      `${baseUrl}/api/matches/${testMatchId}/balls?last=0`
    );
    assert.equal(badLast.status, 400);

    // Legal balls must never share the same (cycle, innings, over, ball)
    const seenLegal = new Set();
    for (const b of allData.balls) {
      if (b.isLegal) {
        const key = `${b.cycle}:${b.innings}:${b.over}:${b.ball}`;
        assert.ok(!seenLegal.has(key), `Duplicate legal ball label: ${key}`);
        seenLegal.add(key);
        assert.ok(b.ball >= 1 && b.ball <= 6);
      }
    }
  });
});
