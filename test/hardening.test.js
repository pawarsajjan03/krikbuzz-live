import 'dotenv/config';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { closePool, getPool, initSchema } from '../src/db/pool.js';
import { isCommentaryValid } from '../src/services/commentary.js';
import { scoreMissedOvers } from '../src/services/predictions.js';
import { generateNextBall } from '../src/services/simulator.js';

describe('Commentary number-word and over guardrails', () => {
  it('rejects "eighteenth over" when over index is 18 (human over 19)', () => {
    const ball = {
      seq: 109,
      batsman: 'Amit Patwardhan',
      bowler: 'Grant Holbrook',
      runs: 1,
      extras: 0,
      isLegal: true,
      isWicket: false,
      over: 18,
      ball: 1,
    };
    const score = { runs: 140, wickets: 3, overs: '18.1' };
    assert.equal(
      isCommentaryValid('The first ball of the eighteenth over is played carefully.', ball, score),
      false
    );
    assert.equal(
      isCommentaryValid('Amit Patwardhan defends in over 18 off Grant Holbrook.', ball, score),
      false
    );
  });

  it('allows "two runs" when runs is 2', () => {
    const ball = {
      seq: 5,
      batsman: 'Amit Patwardhan',
      bowler: 'Grant Holbrook',
      runs: 2,
      extras: 0,
      isLegal: true,
      isWicket: false,
      over: 0,
      ball: 5,
    };
    const score = { runs: 8, wickets: 0, overs: '0.5' };
    assert.equal(
      isCommentaryValid('Amit Patwardhan takes two runs off Grant Holbrook.', ball, score),
      true
    );
  });
});

describe('Hardening: missed over scoring & monotonic last_seq', () => {
  const matchId = `harden-match-${Date.now()}`;
  const userEmail = `harden-${Date.now()}@example.com`;
  let userId;

  before(async () => {
    await initSchema();
    const pool = getPool();

    await pool.query(
      `INSERT INTO matches (id, title, status, current_cycle, current_innings, current_over, last_seq)
       VALUES ($1, 'Hardening Match', 'live', 1, 1, 0, 0)`,
      [matchId]
    );

    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, 'hash', 'HardenFan', 'fan')
       RETURNING id`,
      [userEmail]
    );
    userId = uRes.rows[0].id;
  });

  after(async () => {
    const pool = getPool();
    await pool.query('DELETE FROM matches WHERE id = $1', [matchId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await closePool();
  });

  it('scores missed complete overs idempotently on startup', async () => {
    const pool = getPool();

    // Insert 6 legal balls totaling 8 runs -> bucket '6-10'
    await pool.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batsman, bowler, runs, extras, is_legal, is_wicket)
       VALUES
         ($1, 1, 1, 1, 0, 1, 'Sandeep Kelkar', 'Grant Holbrook', 2, 0, true, false),
         ($1, 2, 1, 1, 0, 2, 'Sandeep Kelkar', 'Grant Holbrook', 1, 0, true, false),
         ($1, 3, 1, 1, 0, 3, 'Nitin Bhosale', 'Grant Holbrook', 4, 0, true, false),
         ($1, 4, 1, 1, 0, 4, 'Nitin Bhosale', 'Grant Holbrook', 0, 0, true, false),
         ($1, 5, 1, 1, 0, 5, 'Nitin Bhosale', 'Grant Holbrook', 1, 0, true, false),
         ($1, 6, 1, 1, 0, 6, 'Sandeep Kelkar', 'Grant Holbrook', 0, 0, true, false)`,
      [matchId]
    );

    await pool.query(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket, points_awarded)
       VALUES ($1, $2, 1, 1, 0, '6-10', NULL)`,
      [userId, matchId]
    );

    const firstRun = await scoreMissedOvers();
    assert.ok(firstRun >= 1);

    const predRes = await pool.query(
      `SELECT points_awarded FROM predictions WHERE user_id = $1 AND match_id = $2`,
      [userId, matchId]
    );
    assert.equal(predRes.rows[0].points_awarded, 10);

    // Running again must not double or re-score
    const secondRun = await scoreMissedOvers();
    assert.equal(secondRun, 0);
  });

  it('keeps seq increasing from matches.last_seq even after old balls are deleted', async () => {
    const pool = getPool();
    await pool.query('DELETE FROM balls WHERE match_id = $1', [matchId]);
    await pool.query('UPDATE matches SET last_seq = 50 WHERE id = $1', [matchId]);

    const nextBall = await generateNextBall(matchId);
    assert.equal(nextBall.seq, 51);
  });

  it('self-heals when matches.last_seq falls below MAX(balls.seq)', async () => {
    const pool = getPool();
    const b1 = await generateNextBall(matchId); // seq 52
    assert.equal(b1.seq, 52);

    // Simulate stale counter reset below existing MAX(seq)
    await pool.query('UPDATE matches SET last_seq = 0 WHERE id = $1', [matchId]);

    const healed = await generateNextBall(matchId);
    assert.equal(healed.seq, 53);

    const matchRes = await pool.query('SELECT last_seq FROM matches WHERE id = $1', [matchId]);
    assert.equal(matchRes.rows[0].last_seq, 53);
  });

  it('assigns unique gap-free seq when two simulator ticks run concurrently', async () => {
    const [a, b] = await Promise.all([
      generateNextBall(matchId),
      generateNextBall(matchId),
    ]);
    const seqs = [a.seq, b.seq].sort((x, y) => x - y);
    assert.deepEqual(seqs, [54, 55]);
  });
});
