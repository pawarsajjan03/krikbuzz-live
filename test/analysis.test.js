import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { computeAnalysis } from '../src/services/analysis.js';

describe('Analysis pure maths', () => {
  it('computes overs, worm, rates, partnerships, powerplay, and milestones accurately', () => {
    const inn1 = [];
    let seq = 0;

    // 7 overs: overs 0..5 are powerplay (total 54 runs, 1 wicket); over 6 has 9 runs and a 50 milestone
    for (let ov = 0; ov < 7; ov += 1) {
      for (let b = 1; b <= 6; b += 1) {
        seq += 1;
        const isWicket = ov === 2 && b === 4;
        const runs = ov === 6 && b === 2 ? 4 : isWicket ? 0 : ov < 6 ? (b === 1 ? 4 : 1) : 1;
        // Add a wide in over 1 before ball 2
        if (ov === 1 && b === 2) {
          inn1.push({
            seq: seq++,
            cycle: 1,
            innings: 1,
            over: ov,
            ball_in_over: 1,
            batsman: 'Aarav Deshmukh',
            non_striker: 'Rohan Kulkarni',
            bowler: 'Vikram Rathore',
            batting_team: 'Bhopal Blazers',
            runs: 0,
            extras: 1,
            is_legal: false,
            is_wicket: false,
          });
        }
        inn1.push({
          seq,
          cycle: 1,
          innings: 1,
          over: ov,
          ball_in_over: b,
          batsman: ov < 3 ? 'Aarav Deshmukh' : 'Kabir Nair',
          non_striker: 'Rohan Kulkarni',
          bowler: ov % 2 === 0 ? 'Vikram Rathore' : 'Kartik Dubey',
          batting_team: 'Bhopal Blazers',
          runs,
          extras: 0,
          is_legal: true,
          is_wicket: isWicket,
        });
      }
    }

    // Add 10 runs of legal balls in over 7 (inProgress!)
    inn1.push({
      seq: seq + 1, cycle: 1, innings: 1, over: 7, ball_in_over: 1,
      batsman: 'Kabir Nair', non_striker: 'Rohan Kulkarni', bowler: 'Kartik Dubey',
      batting_team: 'Bhopal Blazers', runs: 6, extras: 0, is_legal: true, is_wicket: false,
    });
    inn1.push({
      seq: seq + 2, cycle: 1, innings: 1, over: 7, ball_in_over: 2,
      batsman: 'Kabir Nair', non_striker: 'Rohan Kulkarni', bowler: 'Kartik Dubey',
      batting_team: 'Bhopal Blazers', runs: 4, extras: 0, is_legal: true, is_wicket: false,
    });

    // Inject a legacy ball (batting_team NULL) — must be ignored without crashing
    const withLegacy = [
      { seq: 0, cycle: 1, innings: 1, over: 0, ball_in_over: 1, batsman: 'Old', bowler: 'OldB', batting_team: null, runs: 99, extras: 0, is_legal: true, is_wicket: true },
      ...inn1,
    ];

    const a = computeAnalysis(withLegacy, [], {
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      battingTeam: 'Bhopal Blazers',
      otherTeam: 'Jaipur Thunder',
      target: null,
    });

    // Invariants: over runs = total, last worm point = total, partnerships sum = total
    const sumOvers = a.overs.reduce((s, o) => s + o.runs, 0);
    assert.equal(sumOvers, a.total.runs);
    assert.equal(a.overs[a.overs.length - 1].inProgress, true);
    assert.equal(a.worm.selected[a.worm.selected.length - 1].cumulativeRuns, a.total.runs);
    assert.equal(a.worm.selected[a.worm.selected.length - 1].legalBall, a.total.legalBalls);

    const sumPartnerships = a.partnerships.reduce((s, p) => s + p.runs, 0);
    assert.equal(sumPartnerships, a.total.runs);
    assert.equal(a.partnerships.length, 2);
    assert.equal(a.partnerships[0].wicket, 1);
    assert.equal(a.partnerships[1].wicket, null);

    // Powerplay = first 6 overs (over index 0..5)
    const firstSixRuns = a.overs.slice(0, 6).reduce((s, o) => s + o.runs, 0);
    assert.equal(a.powerplay.overs, 6);
    assert.equal(a.powerplay.runs, firstSixRuns);
    assert.equal(a.powerplay.wickets, 1);
    assert.equal(a.powerplay.complete, true);

    // Innings 1 has null requiredRunRate
    assert.ok(a.rates.every((r) => r.requiredRunRate === null));
  });

  it('tracks requiredRunRate in innings 2 and batting milestones (50/100)', () => {
    const balls = [];
    for (let i = 1; i <= 17; i += 1) {
      balls.push({
        seq: i,
        cycle: 1,
        innings: 2,
        over: Math.floor((i - 1) / 6),
        ball_in_over: ((i - 1) % 6) + 1,
        batsman: 'Arjun Malhotra',
        non_striker: 'Dhruv Bansal',
        bowler: 'Ishaan Menon',
        batting_team: 'Jaipur Thunder',
        runs: 6,
        extras: 0,
        is_legal: true,
        is_wicket: false,
      });
    }
    const a = computeAnalysis(balls, [], {
      matchId: 'demo',
      cycle: 1,
      innings: 2,
      battingTeam: 'Jaipur Thunder',
      otherTeam: 'Bhopal Blazers',
      target: 160,
    });

    assert.equal(a.total.runs, 102);
    assert.ok(a.rates[0].requiredRunRate > 0);
    assert.equal(a.milestones.length, 2);
    assert.equal(a.milestones[0].type, 'fifty');
    assert.equal(a.milestones[0].batter, 'Arjun Malhotra');
    assert.equal(a.milestones[1].type, 'hundred');
  });
});

describe('GET /api/matches/:id/analysis endpoint', () => {
  let server;
  let baseUrl;
  const matchId = `analysis-match-${Date.now()}`;

  before(async () => {
    await initSchema();
    const pool = getPool();

    await pool.query(
      `INSERT INTO matches (id, title, status, current_cycle, current_innings, current_over, last_seq)
       VALUES ($1, 'Analysis Test', 'live', 1, 1, 0, 3)`,
      [matchId]
    );
    await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over, ball_in_over,
         batsman, non_striker, bowler, batting_team, runs, extras, is_legal, is_wicket
       )
       VALUES
         ($1, 1, 1, 1, 0, 1, 'Aarav Deshmukh', 'Rohan Kulkarni', 'Vikram Rathore', 'Bhopal Blazers', 4, 0, true, false),
         ($1, 2, 1, 1, 0, 2, 'Aarav Deshmukh', 'Rohan Kulkarni', 'Vikram Rathore', 'Bhopal Blazers', 0, 1, false, false),
         ($1, 3, 1, 1, 0, 2, 'Aarav Deshmukh', 'Rohan Kulkarni', 'Vikram Rathore', 'Bhopal Blazers', 6, 0, true, false)`,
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

  it('matches /scorecard and /api/matches totals and validates params', async () => {
    const [anRes, scRes, mRes] = await Promise.all([
      fetch(`${baseUrl}/api/matches/${matchId}/analysis`),
      fetch(`${baseUrl}/api/matches/${matchId}/scorecard`),
      fetch(`${baseUrl}/api/matches`),
    ]);
    assert.equal(anRes.status, 200);
    const an = await anRes.json();
    const sc = await scRes.json();
    const match = (await mRes.json()).matches.find((m) => m.id === matchId);

    assert.equal(an.total.runs, sc.total.runs);
    assert.equal(an.total.wickets, sc.total.wickets);
    assert.equal(an.total.overs, sc.total.overs);
    assert.equal(an.total.runs, match.score.runs);
    assert.equal(an.overs.reduce((s, o) => s + o.runs, 0), sc.total.runs);
    assert.equal(an.partnerships.reduce((s, p) => s + p.runs, 0), sc.total.runs);

    assert.equal((await fetch(`${baseUrl}/api/matches/${matchId}/analysis?innings=3`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/matches/${matchId}/analysis?cycle=0`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/matches/missing-match/analysis`)).status, 404);
  });
});
