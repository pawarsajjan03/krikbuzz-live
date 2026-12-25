import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { generateAndSaveCommentary } from './commentary.js';
import { scoreCompletedOver } from './predictions.js';
import { computeScoreboard, MAX_LEGAL_BALLS } from './scoreboard.js';
import { generateAndSaveInningsSummary } from './summary.js';

const BATTERS = ['Rohit', 'Virat', 'Surya', 'Gill', 'Hardik', 'Pant'];
const BOWLERS = ['Starc', 'Cummins', 'Hazlewood', 'Zampa', 'Marsh'];

// Realistic delivery distribution:
// ~4% extras (wides / no-balls); among legal balls: ~35% dot, 30% 1, 10% 2, 3% 3, 12% 4, 4% 6, 3% wicket
function pickRealisticOutcome() {
  const r = Math.random();
  if (r < 0.02) return { runs: 0, extras: 1, isLegal: false, isWicket: false }; // wide
  if (r < 0.04) return { runs: 1, extras: 1, isLegal: false, isWicket: false }; // no-ball

  const legal = Math.random();
  if (legal < 0.36) return { runs: 0, extras: 0, isLegal: true, isWicket: false }; // dot
  if (legal < 0.67) return { runs: 1, extras: 0, isLegal: true, isWicket: false }; // single
  if (legal < 0.77) return { runs: 2, extras: 0, isLegal: true, isWicket: false }; // two
  if (legal < 0.80) return { runs: 3, extras: 0, isLegal: true, isWicket: false }; // three
  if (legal < 0.925) return { runs: 4, extras: 0, isLegal: true, isWicket: false }; // four
  if (legal < 0.968) return { runs: 6, extras: 0, isLegal: true, isWicket: false }; // six
  return { runs: 0, extras: 0, isLegal: true, isWicket: true }; // wicket
}

let simulatorTimer = null;
let isTickRunning = false;

/**
 * Ensure the always-live "demo" match exists in the database.
 */
export async function ensureDemoMatch() {
  await getPool().query(
    `INSERT INTO matches (id, title, status, current_innings, current_over)
     VALUES ('demo', 'India vs Australia (Live Demo)', 'live', 1, 0)
     ON CONFLICT (id) DO NOTHING`
  );
}

/**
 * Map a database ball row to the public API/WS ball shape.
 */
export function formatBall(row) {
  return {
    seq: row.seq,
    matchId: row.match_id,
    cycle: row.cycle ?? 1,
    innings: row.innings,
    over: row.over,
    ball: row.ball_in_over,
    batsman: row.batsman,
    bowler: row.bowler,
    runs: row.runs,
    extras: row.extras,
    isLegal: row.is_legal,
    isWicket: row.is_wicket,
    dismissedBatsman: row.dismissed_batsman ?? null,
    commentary: row.commentary,
    createdAt: row.created_at,
  };
}

/**
 * Generate and save the next ball for a match inside a transaction.
 * Locks the match row with FOR UPDATE so concurrent writers cannot collide on seq.
 */
export async function generateNextBall(matchId) {
  const client = await getPool().connect();
  let savedRow;
  let scoreAfter;
  let overFinished = false;

  try {
    await client.query('BEGIN');

    const matchRes = await client.query(
      `SELECT id, current_cycle, current_innings, current_over, last_seq
       FROM matches
       WHERE id = $1
       FOR UPDATE`,
      [matchId]
    );

    if (matchRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return null;
    }

    const match = matchRes.rows[0];
    const seqRes = await client.query(
      `SELECT GREATEST($2::int, COALESCE(MAX(seq), 0)::int) + 1 AS next_seq
       FROM balls
       WHERE match_id = $1`,
      [matchId, match.last_seq ?? 0]
    );
    const nextSeq = seqRes.rows[0].next_seq;

    // Continue from the newest saved ball so restarts never accidentally start a new cycle
    const latestRes = await client.query(
      `SELECT cycle, innings
       FROM balls
       WHERE match_id = $1
       ORDER BY seq DESC
       LIMIT 1`,
      [matchId]
    );

    let cycle = latestRes.rowCount > 0 ? (latestRes.rows[0].cycle ?? 1) : (match.current_cycle ?? 1);

    const ballsRes = await client.query(
      `SELECT seq, cycle, innings, over, ball_in_over, runs, extras, is_legal, is_wicket
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, cycle]
    );

    const existingBalls = ballsRes.rows;
    const currentScore = computeScoreboard(existingBalls);
    const inningsEnded =
      currentScore.wickets >= 10 || currentScore.legalBalls >= MAX_LEGAL_BALLS;

    let innings = currentScore.innings;
    let legalBallsInInnings = currentScore.legalBalls;

    if (inningsEnded) {
      if (innings === 1) {
        innings = 2;
      } else {
        innings = 1;
        cycle += 1;
      }
      legalBallsInInnings = 0;
    }

    const outcome = pickRealisticOutcome();
    const nextLegalCount = outcome.isLegal
      ? legalBallsInInnings + 1
      : legalBallsInInnings;

    const over = outcome.isLegal
      ? Math.floor((nextLegalCount - 1) / 6)
      : Math.floor(legalBallsInInnings / 6);
    const ballInOver = outcome.isLegal
      ? ((nextLegalCount - 1) % 6) + 1
      : (legalBallsInInnings % 6);

    overFinished = outcome.isLegal && nextLegalCount % 6 === 0;

    const batsman = BATTERS[nextSeq % BATTERS.length];
    const bowler = BOWLERS[over % BOWLERS.length];

    const dismissedBatsman = outcome.isWicket ? batsman : null;

    const insertRes = await client.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over, ball_in_over,
         batsman, bowler, runs, extras, is_legal, is_wicket, dismissed_batsman, commentary
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL)
       RETURNING *`,
      [
        matchId,
        nextSeq,
        cycle,
        innings,
        over,
        ballInOver,
        batsman,
        bowler,
        outcome.runs,
        outcome.extras,
        outcome.isLegal,
        outcome.isWicket,
        dismissedBatsman,
      ]
    );

    savedRow = insertRes.rows[0];
    scoreAfter = computeScoreboard([
      ...existingBalls.filter((b) => b.innings === innings),
      savedRow,
    ]);

    await client.query(
      `UPDATE matches
       SET current_cycle = $2, current_innings = $3, current_over = $4, last_seq = $5
       WHERE id = $1`,
      [matchId, cycle, innings, over, nextSeq]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const ball = formatBall(savedRow);
  matchEvents.emit('ball', ball);
  matchEvents.emit('score', {
    matchId,
    cycle: savedRow.cycle ?? 1,
    innings: scoreAfter.innings,
    over: savedRow.over,
    runs: scoreAfter.runs,
    wickets: scoreAfter.wickets,
    overs: scoreAfter.overs,
    runRate: scoreAfter.runRate,
    legalBalls: scoreAfter.legalBalls,
  });

  generateAndSaveCommentary(ball, scoreAfter).catch((err) =>
    console.error('Commentary generation failed:', err.message)
  );

  if (overFinished) {
    scoreCompletedOver(matchId, savedRow.cycle, savedRow.innings, savedRow.over).catch(
      (err) => console.error('Over scoring failed:', err.message)
    );
  }

  if (scoreAfter.wickets >= 10 || scoreAfter.legalBalls >= MAX_LEGAL_BALLS) {
    generateAndSaveInningsSummary(matchId, savedRow.cycle, savedRow.innings).catch(
      (err) => console.error('Innings summary failed:', err.message)
    );
  }

  return ball;
}

/**
 * Start the single always-live simulator loop for the "demo" match.
 * Safe to call multiple times; only one interval runs per server.
 */
export function startSimulator(intervalMs = 2500) {
  if (simulatorTimer) {
    return;
  }

  let consecutiveFailures = 0;
  let backoffUntil = 0;

  simulatorTimer = setInterval(async () => {
    if (isTickRunning) {
      return;
    }
    if (Date.now() < backoffUntil) {
      return;
    }
    isTickRunning = true;
    try {
      await generateNextBall('demo');
      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 5) {
        console.error(
          `Simulator paused for 30s after ${consecutiveFailures} consecutive failures: ${err.message}`
        );
        backoffUntil = Date.now() + 30_000;
        consecutiveFailures = 0;
      } else {
        console.error('Simulator tick failed:', err.message);
      }
    } finally {
      isTickRunning = false;
    }
  }, intervalMs);

  simulatorTimer.unref?.();
}

/**
 * Stop the simulator loop cleanly.
 */
export function stopSimulator() {
  if (simulatorTimer) {
    clearInterval(simulatorTimer);
    simulatorTimer = null;
  }
}

/**
 * Return the number of active simulator loops in this process (must be 0 or 1).
 */
export function getSimulatorCount() {
  return simulatorTimer ? 1 : 0;
}
