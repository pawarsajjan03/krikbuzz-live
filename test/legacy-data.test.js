import 'dotenv/config';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { deriveInningsState, isLegacyBall } from '../src/services/inningsEngine.js';
import { generateNextBall } from '../src/services/simulator.js';
import { computeInningsSummaryFacts, generateAndSaveInningsSummary } from '../src/services/summary.js';
import { scoreCompletedOver } from '../src/services/predictions.js';
import { resetDemoData } from '../scripts/reset-demo-data.js';

describe('Legacy data handling (batting_team NULL)', () => {
  let server;
  let baseUrl;
  const matchId = `legacy-match-${Date.now()}`;
  const userEmail = `legacy-fan-${Date.now()}@test.invalid`;
  let userId;

  before(async () => {
    await initSchema();
    const pool = getPool();

    await pool.query(
      `INSERT INTO matches (id, title, status, current_cycle, current_innings, current_over, last_seq)
       VALUES ($1, 'Legacy Test Match', 'live', 3, 1, 0, 20)`,
      [matchId]
    );

    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, 'hash', 'LegacyFan', 'fan')
       RETURNING id`,
      [userEmail]
    );
    userId = uRes.rows[0].id;

    // Seed old-engine balls with batting_team NULL, non_striker NULL, dismissal_text NULL
    await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over, ball_in_over,
         batsman, bowler, runs, extras, is_legal, is_wicket, batting_team, created_at
       )
       VALUES
         ($1, 18, 3, 1, 0, 1, 'OldBatterOne', 'OldBowlerOne', 4, 0, true, false, NULL, NOW() - INTERVAL '2 hours'),
         ($1, 19, 3, 1, 0, 2, 'OldBatterOne', 'OldBowlerOne', 0, 0, true, true, NULL, NOW() - INTERVAL '2 hours'),
         ($1, 20, 3, 1, 0, 3, 'OldBatterTwo', 'OldBowlerOne', 1, 0, true, false, NULL, NOW() - INTERVAL '2 hours')`,
      [matchId]
    );

    // Seed legacy summary, legacy prediction, and old chat message
    await pool.query(
      `INSERT INTO innings_summaries (match_id, cycle, innings, text)
       VALUES ($1, 3, 1, '["old 1","old 2","old 3"]')`,
      [matchId]
    );
    await pool.query(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket, points_awarded)
       VALUES ($1, $2, 3, 1, 1, '6-10', NULL)`,
      [userId, matchId]
    );
    await pool.query(
      `INSERT INTO chat_messages (match_id, user_id, text, created_at)
       VALUES ($1, $2, 'Old engine chat', NOW() - INTERVAL '1 hour')`,
      [matchId, userId]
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
    const pool = getPool();
    await pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await closePool();
  });

  it('deriveInningsState and APIs never crash on legacy balls with batting_team NULL', async () => {
    const legacyRows = [
      { seq: 1, cycle: 3, innings: 1, over: 0, ball_in_over: 1, batsman: 'OldA', bowler: 'OldB', batting_team: null, runs: 4, extras: 0, is_legal: true, is_wicket: false },
    ];
    assert.equal(isLegacyBall(legacyRows[0]), true);
    const derived = deriveInningsState(legacyRows, 1);
    assert.equal(derived.hasLegacy, true);
    assert.equal(derived.runs, 4);

    const [matchesRes, scRes, askRes] = await Promise.all([
      fetch(`${baseUrl}/api/matches`),
      fetch(`${baseUrl}/api/matches/${matchId}/scorecard`),
      fetch(`${baseUrl}/api/matches/${matchId}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What is the score?' }),
      }),
    ]);

    assert.equal(matchesRes.status, 200);
    const { matches } = await matchesRes.json();
    const m = matches.find((row) => row.id === matchId);
    assert.ok(m);
    assert.equal(m.score.runs, 5);
    assert.equal(m.score.wickets, 1);

    assert.equal(scRes.status, 200);
    const sc = await scRes.json();
    assert.equal(sc.total.runs, 5);

    assert.equal(askRes.status, 200);
    const ask = await askRes.json();
    assert.match(ask.answer, /5\/1/);
  });

  it('closes legacy innings, starts a fresh cycle with new engine, and keeps seq increasing', async () => {
    const pool = getPool();
    const nextBall = await generateNextBall(matchId);

    // Closed cycle 3 -> started cycle 4, innings 1, over 0, ball 1, with batting_team populated
    assert.equal(nextBall.cycle, 4);
    assert.equal(nextBall.innings, 1);
    assert.equal(nextBall.over, 0);
    assert.equal(nextBall.seq, 21);
    assert.equal(nextBall.battingTeam, 'India');
    assert.ok(nextBall.nonStriker);

    const matchRes = await pool.query('SELECT last_seq, current_cycle FROM matches WHERE id = $1', [matchId]);
    assert.equal(matchRes.rows[0].last_seq, 21);
    assert.equal(matchRes.rows[0].current_cycle, 4);

    // Add a new-engine chat message after the new ball; cleanup must keep it
    await pool.query(
      `INSERT INTO chat_messages (match_id, user_id, text, created_at)
       VALUES ($1, $2, 'New engine chat', NOW() + INTERVAL '1 minute')`,
      [matchId, userId]
    );
  });

  it('resetDemoData dry-runs safely, deletes only legacy data with --yes, preserves last_seq and users', async () => {
    const pool = getPool();
    const logs = [];
    const logger = (line) => logs.push(line);

    // Dry run first: must NOT delete anything
    const dry = await resetDemoData({ matchId, apply: false, pool, logger });
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.legacyCycles, [3]);
    assert.deepEqual(dry.counts, {
      balls: 3,
      summaries: 1,
      predictions: 1,
      chatMessages: 1,
    });
    assert.equal(dry.lastSeq, 21);

    const stillThere = await pool.query('SELECT COUNT(*)::int AS cnt FROM balls WHERE match_id = $1 AND batting_team IS NULL', [matchId]);
    assert.equal(stillThere.rows[0].cnt, 3);

    // Apply on temp test match only (never on "demo" in tests)
    const applied = await resetDemoData({ matchId, apply: true, pool, logger });
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.counts, {
      balls: 3,
      summaries: 1,
      predictions: 1,
      chatMessages: 1,
    });

    // Legacy rows deleted, new-engine ball & chat kept, last_seq untouched, user kept
    const legacyLeft = await pool.query('SELECT COUNT(*)::int AS cnt FROM balls WHERE match_id = $1 AND batting_team IS NULL', [matchId]);
    assert.equal(legacyLeft.rows[0].cnt, 0);

    const newLeft = await pool.query('SELECT COUNT(*)::int AS cnt FROM balls WHERE match_id = $1 AND batting_team IS NOT NULL', [matchId]);
    assert.equal(newLeft.rows[0].cnt, 1);

    const chatLeft = await pool.query('SELECT text FROM chat_messages WHERE match_id = $1', [matchId]);
    assert.deepEqual(chatLeft.rows.map((r) => r.text), ['New engine chat']);

    const matchAfter = await pool.query('SELECT last_seq FROM matches WHERE id = $1', [matchId]);
    assert.equal(matchAfter.rows[0].last_seq, 21);

    const userStillThere = await pool.query('SELECT id FROM users WHERE id = $1', [userId]);
    assert.equal(userStillThere.rowCount, 1);
  });

  it('treats balls from unconfigured teams like legacy balls and starts a fresh cycle', async () => {
    const pool = getPool();
    assert.equal(isLegacyBall({ batting_team: 'Bhopal Blazers' }), true);
    assert.equal(
      isLegacyBall({ batting_team: 'India', batsman: 'Abhishek Sharma', bowler: 'Mitchell Starc' }),
      false
    );
    assert.equal(
      isLegacyBall({ batting_team: 'Australia', batsman: 'Travis Head', bowler: 'Jasprit Bumrah' }),
      false
    );

    // Insert a ball from an unconfigured previous team at seq 22 in cycle 4
    await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over, ball_in_over,
         batsman, bowler, runs, extras, is_legal, is_wicket, batting_team
       )
       VALUES ($1, 22, 4, 1, 0, 2, 'OldBatter', 'OldBowler', 2, 0, true, false, 'Bhopal Blazers')`,
      [matchId]
    );
    await pool.query('UPDATE matches SET last_seq = 22 WHERE id = $1', [matchId]);

    const dry = await resetDemoData({ matchId, apply: false, pool, logger: () => {} });
    assert.deepEqual(dry.legacyCycles, [4]);
    assert.equal(dry.counts.balls, 1);

    const nextBall = await generateNextBall(matchId);
    assert.equal(nextBall.cycle, 5);
    assert.equal(nextBall.innings, 1);
    assert.equal(nextBall.seq, 23);
    assert.equal(nextBall.battingTeam, 'India');
  });

  it('flags mixed innings with old fictional player names as legacy and handles them safely', async () => {
    const pool = getPool();

    const fictionalBatsmanBall = {
      batting_team: 'India',
      batsman: 'Amit Patwardhan',
      non_striker: 'Sanju Samson',
      bowler: 'Mitchell Starc',
    };
    const fictionalBowlerBall = {
      batting_team: 'India',
      batsman: 'Abhishek Sharma',
      non_striker: 'Sanju Samson',
      bowler: 'Grant Holbrook',
    };
    const fictionalNonStrikerBall = {
      batting_team: 'India',
      batsman: 'Abhishek Sharma',
      non_striker: 'Nitin Bhosale',
      bowler: 'Mitchell Starc',
    };
    const validSquadBall = {
      batting_team: 'India',
      batsman: 'Abhishek Sharma',
      non_striker: 'Sanju Samson',
      bowler: 'Mitchell Starc',
    };

    assert.equal(isLegacyBall(fictionalBatsmanBall), true);
    assert.equal(isLegacyBall(fictionalBowlerBall), true);
    assert.equal(isLegacyBall(fictionalNonStrikerBall), true);
    assert.equal(isLegacyBall(validSquadBall), false);

    // Mix an old fictional-player ball into cycle 5 (which already has valid ball seq 23)
    await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over, ball_in_over,
         batsman, non_striker, bowler, batting_team, runs, extras, is_legal, is_wicket
       )
       VALUES ($1, 24, 5, 1, 0, 2, 'Amit Patwardhan', 'Nitin Bhosale', 'Grant Holbrook', 'India', 4, 0, true, false)`,
      [matchId]
    );
    await pool.query('UPDATE matches SET last_seq = 24 WHERE id = $1', [matchId]);

    // None of scorecard, analysis, ask, summaries, or prediction scoring should crash
    const [scRes, anRes, askRes] = await Promise.all([
      fetch(`${baseUrl}/api/matches/${matchId}/scorecard?cycle=5&innings=1`),
      fetch(`${baseUrl}/api/matches/${matchId}/analysis?cycle=5&innings=1`),
      fetch(`${baseUrl}/api/matches/${matchId}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What is the score?' }),
      }),
    ]);
    assert.equal(scRes.status, 200);
    assert.equal(anRes.status, 200);
    assert.equal(askRes.status, 200);

    const facts = await computeInningsSummaryFacts(matchId, 5, 1);
    assert.ok(facts);
    const savedSummary = await generateAndSaveInningsSummary(matchId, 5, 1, {
      llmCall: async () => { throw new Error('use template'); },
    });
    assert.ok(savedSummary);
    assert.equal(savedSummary.highlights.length, 3);
    assert.equal(await scoreCompletedOver(matchId, 5, 1, 0), 0);

    const dry = await resetDemoData({ matchId, apply: false, pool, logger: () => {} });
    assert.ok(dry.legacyCycles.includes(5));
    assert.equal(dry.counts.balls, 2); // seq 22 (Bhopal Blazers) + seq 24 (fictional players)

    const nextBall = await generateNextBall(matchId);
    assert.equal(nextBall.cycle, 6);
    assert.equal(nextBall.innings, 1);
    assert.equal(nextBall.seq, 25);
    assert.equal(nextBall.battingTeam, 'India');

    const mRow = await pool.query('SELECT last_seq FROM matches WHERE id = $1', [matchId]);
    assert.equal(mRow.rows[0].last_seq, 25);
  });
});
