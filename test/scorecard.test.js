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
      // Over 0 (Grant Holbrook): 6 legal dots = 1 maiden over!
      { seq: 1, cycle: 1, innings: 1, over: 0, ball_in_over: 1, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 2, cycle: 1, innings: 1, over: 0, ball_in_over: 2, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 3, cycle: 1, innings: 1, over: 0, ball_in_over: 3, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 4, cycle: 1, innings: 1, over: 0, ball_in_over: 4, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 5, cycle: 1, innings: 1, over: 0, ball_in_over: 5, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      { seq: 6, cycle: 1, innings: 1, over: 0, ball_in_over: 6, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: false },
      // Over 1 (Nathaniel Caldwell): wide (not ball faced), no-ball + 2, six, wicket (old row without dismissed_batsman)
      { seq: 7, cycle: 1, innings: 1, over: 1, ball_in_over: 0, batsman: 'Nitin Bhosale', bowler: 'Nathaniel Caldwell', runs: 0, extras: 1, is_legal: false, is_wicket: false },
      { seq: 8, cycle: 1, innings: 1, over: 1, ball_in_over: 0, batsman: 'Nitin Bhosale', bowler: 'Nathaniel Caldwell', runs: 2, extras: 1, is_legal: false, is_wicket: false },
      { seq: 9, cycle: 1, innings: 1, over: 1, ball_in_over: 1, batsman: 'Nitin Bhosale', bowler: 'Nathaniel Caldwell', runs: 6, extras: 0, is_legal: true, is_wicket: false },
      { seq: 10, cycle: 1, innings: 1, over: 1, ball_in_over: 2, batsman: 'Nitin Bhosale', bowler: 'Nathaniel Caldwell', runs: 0, extras: 0, is_legal: true, is_wicket: true, dismissed_batsman: null },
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

    const aarav = sc.batting.find((b) => b.name === 'Amit Patwardhan');
    assert.deepEqual(aarav, {
      name: 'Amit Patwardhan',
      runs: 0,
      balls: 6,
      fours: 0,
      sixes: 0,
      strikeRate: 0,
      out: false,
      dismissal: 'not out',
    });

    const rohan = sc.batting.find((b) => b.name === 'Nitin Bhosale');
    // Runs = 2 (off no-ball) + 6 = 8; legal balls faced = 2 (wide and no-ball not counted); SR = 400
    assert.deepEqual(rohan, {
      name: 'Nitin Bhosale',
      runs: 8,
      balls: 2,
      fours: 0,
      sixes: 1,
      strikeRate: 400,
      out: true,
      dismissal: 'b Nathaniel Caldwell',
    });

    const vikram = sc.bowling.find((b) => b.name === 'Grant Holbrook');
    assert.equal(vikram.overs, '1.0');
    assert.equal(vikram.maidens, 1);
    assert.equal(vikram.runs, 0);
    assert.equal(vikram.economy, 0);

    const kartik = sc.bowling.find((b) => b.name === 'Nathaniel Caldwell');
    assert.equal(kartik.overs, '0.2');
    assert.equal(kartik.runs, 10);
    assert.equal(kartik.wickets, 1);
    assert.equal(kartik.wides, 1);
    assert.equal(kartik.noBalls, 1);
    assert.equal(kartik.economy, 30);

    assert.deepEqual(sc.fallOfWickets, [
      { wicket: 1, runs: 10, over: '1.2', batsman: 'Nitin Bhosale' },
    ]);
  });

  it('uses explicit dismissal_text and keeps each batter once in fallOfWickets', () => {
    const balls = [
      { seq: 1, cycle: 1, innings: 1, over: 0, ball_in_over: 1, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: true, dismissed_batsman: 'Amit Patwardhan', dismissal_text: 'c Callum Pritchard b Grant Holbrook' },
      // Defensive check: even if malformed duplicate row existed, FoW lists the batter once
      { seq: 2, cycle: 1, innings: 1, over: 0, ball_in_over: 2, batsman: 'Amit Patwardhan', bowler: 'Grant Holbrook', runs: 0, extras: 0, is_legal: true, is_wicket: true, dismissed_batsman: 'Amit Patwardhan', dismissal_text: 'b Grant Holbrook' },
    ];
    const sc = computeScorecard(balls, { matchId: 'demo', cycle: 1, innings: 1 });
    assert.equal(sc.fallOfWickets.length, 1);
    assert.equal(sc.batting[0].dismissal, 'b Grant Holbrook');
    // Check explicit dismissal text formatting on clean single wicket
    const clean = computeScorecard([balls[0]], { matchId: 'demo', cycle: 1, innings: 1 });
    assert.equal(clean.batting[0].dismissal, 'c Callum Pritchard b Grant Holbrook');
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
         ($1, 1, 1, 1, 0, 1, 'Amit Patwardhan', 'Grant Holbrook', 4, 0, true, false, NULL),
         ($1, 2, 1, 1, 0, 2, 'Amit Patwardhan', 'Grant Holbrook', 0, 0, true, true, 'Amit Patwardhan'),
         ($1, 3, 1, 1, 0, 3, 'Nitin Bhosale', 'Grant Holbrook', 6, 0, true, false, NULL)`,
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
    assert.ok(!sc.yetToBat.includes('Amit Patwardhan'));
    assert.ok(!sc.yetToBat.includes('Nitin Bhosale'));

    const badInn = await fetch(`${baseUrl}/api/matches/${matchId}/scorecard?innings=3`);
    assert.equal(badInn.status, 400);

    const missing = await fetch(`${baseUrl}/api/matches/does-not-exist/scorecard`);
    assert.equal(missing.status, 404);
  });
});
