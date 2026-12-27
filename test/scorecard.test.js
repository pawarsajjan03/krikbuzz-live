import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { computeScorecard } from '../src/services/scoreboard.js';

describe('Scorecard pure maths', () => {
  it('handles wides, no-balls with runs, wickets, sixes, maiden overs, and rounding', () => {
    const balls = [
      // Over 0 (Vikram Rathore): 6 legal dots = 1 maiden over!
      { seq: 1, cycle: 1, innings: 1, over: 0, ball_in_over: 1, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 2, cycle: 1, innings: 1, over: 0, ball_in_over: 2, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 3, cycle: 1, innings: 1, over: 0, ball_in_over: 3, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 4, cycle: 1, innings: 1, over: 0, ball_in_over: 4, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 5, cycle: 1, innings: 1, over: 0, ball_in_over: 5, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 6, cycle: 1, innings: 1, over: 0, ball_in_over: 6, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      // Over 1 (Kartik Dubey): wide (not ball faced), no-ball + 2, six, wicket (old row without dismissed_batsman)
      { seq: 7, cycle: 1, innings: 1, over: 1, ball_in_over: 0, batsman: 'Rohan Kulkarni', bowler: 'Kartik Dubey', runs: 0, extras: 1, is_legal: false, is_wicket: false },
      { seq: 8, cycle: 1, innings: 1, over: 1, ball_in_over: 0, batsman: 'Rohan Kulkarni', bowler: 'Kartik Dubey', runs: 2, extras: 1, is_legal: false, is_wicket: false },
      { seq: 9, cycle: 1, innings: 1, over: 1, ball_in_over: 1, batsman: 'Rohan Kulkarni', bowler: 'Kartik Dubey', runs: 6, extras: 0, is_legal: true, is_wicket: false },
      { seq: 10, cycle: 1, innings: 1, over: 1, ball_in_over: 2, batsman: 'Rohan Kulkarni', bowler: 'Kartik Dubey', runs: 0, extras: 0, is_legal: true, is_wicket: true, dismissed_batsman: null },
    ];

    const sc = computeScorecard(balls, { matchId: 'demo', cycle: 1, innings: 1 });

    // Total: 0 + 1 (wd) + 3 (nb+2) + 6 + 0 = 10 runs, 1 wicket, 8 legal balls = 1.2 overs
    assert.deepEqual(sc.total, {
      runs: 10,
      wickets: 1,
      overs: '1.2',
      runRate: 7.5,
      legalBalls: 8,
    });
    assert.equal(sc.complete, false);
    assert.deepEqual(sc.extras, { wides: 1, noBalls: 1, total: 2 });

    const aarav = sc.batting.find((b) => b.name === 'Aarav Deshmukh');
    assert.deepEqual(aarav, {
      name: 'Aarav Deshmukh',
      runs: 0,
      balls: 6,
      fours: 0,
      sixes: 0,
      strikeRate: 0,
      out: false,
      dismissal: 'not out',
    });

    const rohan = sc.batting.find((b) => b.name === 'Rohan Kulkarni');
    // Runs = 2 (off no-ball) + 6 = 8; legal balls faced = 2 (wide and no-ball not counted); SR = 400
    assert.deepEqual(rohan, {
      name: 'Rohan Kulkarni',
      runs: 8,
      balls: 2,
      fours: 0,
      sixes: 1,
      strikeRate: 400,
      out: true,
      dismissal: 'b Kartik Dubey',
    });

    const vikram = sc.bowling.find((b) => b.name === 'Vikram Rathore');
    assert.equal(vikram.overs, '1.0');
    assert.equal(vikram.maidens, 1);
    assert.equal(vikram.runs, 0);
    assert.equal(vikram.economy, 0);

    const kartik = sc.bowling.find((b) => b.name === 'Kartik Dubey');
    assert.equal(kartik.overs, '0.2');
    assert.equal(kartik.runs, 10);
    assert.equal(kartik.wickets, 1);
    assert.equal(kartik.wides, 1);
    assert.equal(kartik.noBalls, 1);
    assert.equal(kartik.economy, 30);

    assert.deepEqual(sc.fallOfWickets, [
      { wicket: 1, runs: 10, over: '1.2', batsman: 'Rohan Kulkarni' },
    ]);
  });

  it('uses explicit dismissal_text and keeps each batter once in fallOfWickets', () => {
    const balls = [
      { seq: 1, cycle: 1, innings: 1, over: 0, ball_in_over: 1, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: true, dismissed_batsman: 'Aarav Deshmukh', dismissal_text: 'c Arjun Malhotra b Vikram Rathore' },
      // Defensive check: even if malformed duplicate row existed, FoW lists the batter once
      { seq: 2, cycle: 1, innings: 1, over: 0, ball_in_over: 2, batsman: 'Aarav Deshmukh', bowler: 'Vikram Rathore', runs: 0, extras: 0, is_legal: true, is_wicket: true, dismissed_batsman: 'Aarav Deshmukh', dismissal_text: 'b Vikram Rathore' },
    ];
    const sc = computeScorecard(balls, { matchId: 'demo', cycle: 1, innings: 1 });
    assert.equal(sc.fallOfWickets.length, 1);
    assert.equal(sc.batting[0].dismissal, 'b Vikram Rathore');
    // Check explicit dismissal text formatting on clean single wicket
    const clean = computeScorecard([balls[0]], { matchId: 'demo', cycle: 1, innings: 1 });
    assert.equal(clean.batting[0].dismissal, 'c Arjun Malhotra b Vikram Rathore');
  });
});

describe('GET /api/matches/:id/scorecard endpoint', () => {
  let server;
  let baseUrl;
  const matchId = `sc-match-${Date.now()}`;

  before(async () => {
    await initSchema();
    const pool = getPool();

    await pool.query(
      `INSERT INTO matches (id, title, status, current_cycle, current_innings, current_over, last_seq)
       VALUES ($1, 'Scorecard Test', 'live', 1, 1, 0, 3)`,
      [matchId]
    );

    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, runs, extras, is_legal, is_wicket, dismissed_batsman)
       VALUES
         ($1, 1, 1, 1, 0, 1, 'Aarav Deshmukh', 'Vikram Rathore', 4, 0, true, false, NULL),
         ($1, 2, 1, 1, 0, 2, 'Aarav Deshmukh', 'Vikram Rathore', 0, 0, true, true, 'Aarav Deshmukh'),
         ($1, 3, 1, 1, 0, 3, 'Rohan Kulkarni', 'Vikram Rathore', 6, 0, true, false, NULL)`,
      [matchId]
    );

    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await getPool().query('DELETE FROM matches WHERE id = $1', [matchId]);
    await closePool();
  });

  it('returns scorecard matching GET /api/matches totals, plus 404/400 validation', async () => {
    const [scRes, matchesRes] = await Promise.all([
      fetch(`${baseUrl}/api/matches/${matchId}/scorecard`),
      fetch(`${baseUrl}/api/matches`),
    ]);
    assert.equal(scRes.status, 200);
    const sc = await scRes.json();
    const match = (await matchesRes.json()).matches.find((m) => m.id === matchId);

    assert.equal(sc.matchId, matchId);
    assert.equal(sc.cycle, match.currentCycle);
    assert.equal(sc.innings, match.currentInnings);
    assert.equal(sc.total.runs, match.score.runs);
    assert.equal(sc.total.wickets, match.score.wickets);
    assert.equal(sc.total.overs, match.score.overs);
    assert.equal(sc.total.runRate, match.score.runRate);
    assert.equal(sc.batting.length, 2);
    assert.equal(sc.bowling.length, 1);
    assert.equal(sc.fallOfWickets.length, 1);
    assert.equal(sc.currentOver.length, 3);
    assert.ok(Array.isArray(sc.yetToBat));
    assert.equal(sc.yetToBat.length, 9);
    assert.ok(!sc.yetToBat.includes('Aarav Deshmukh'));
    assert.ok(!sc.yetToBat.includes('Rohan Kulkarni'));

    const badInn = await fetch(`${baseUrl}/api/matches/${matchId}/scorecard?innings=3`);
    assert.equal(badInn.status, 400);

    const missing = await fetch(`${baseUrl}/api/matches/does-not-exist/scorecard`);
    assert.equal(missing.status, 404);
  });
});
