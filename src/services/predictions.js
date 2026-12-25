import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { computeScoreboard, MAX_LEGAL_BALLS, MAX_OVERS } from './scoreboard.js';

export const VALID_BUCKETS = ['0-5', '6-10', '11+'];
export { MAX_OVERS };

/**
 * Map total runs in an over to its prediction bucket.
 */
export function getRunsBucket(totalRuns) {
  if (totalRuns <= 5) return '0-5';
  if (totalRuns <= 10) return '6-10';
  return '11+';
}

/**
 * Pure scoring function: 10 for exact match, 3 for adjacent bucket, 0 otherwise.
 */
export function scorePrediction(predictedBucket, actualBucket) {
  if (predictedBucket === actualBucket) return 10;
  const predIdx = VALID_BUCKETS.indexOf(predictedBucket);
  const actualIdx = VALID_BUCKETS.indexOf(actualBucket);
  if (predIdx === -1 || actualIdx === -1) return 0;
  return Math.abs(predIdx - actualIdx) === 1 ? 3 : 0;
}

/**
 * Determine the next unstarted (cycle, innings, over) eligible for prediction.
 */
export function getNextPredictableOver(currentCycle, cycleBalls) {
  if (!cycleBalls || cycleBalls.length === 0) {
    return { cycle: currentCycle, innings: 1, over: 0, available: true };
  }

  const score = computeScoreboard(cycleBalls);
  const inningsEnded = score.wickets >= 10 || score.legalBalls >= MAX_LEGAL_BALLS;

  if (inningsEnded) {
    if (score.innings === 1) {
      return { cycle: currentCycle, innings: 2, over: 0, available: true };
    }
    return { cycle: currentCycle + 1, innings: 1, over: 0, available: true };
  }

  const inningsBalls = cycleBalls.filter((b) => b.innings === score.innings);
  if (inningsBalls.length === 0) {
    return { cycle: currentCycle, innings: score.innings, over: 0, available: true };
  }

  const latestBall = inningsBalls[inningsBalls.length - 1];
  const nextOver = latestBall.over + 1;

  if (nextOver >= MAX_OVERS) {
    return {
      cycle: currentCycle,
      innings: score.innings,
      over: nextOver,
      available: false,
      reason: 'innings_ending',
    };
  }

  return {
    cycle: currentCycle,
    innings: score.innings,
    over: nextOver,
    available: true,
  };
}

/**
 * Fetch the match leaderboard sorted by total points DESC, then earliest prediction ASC.
 */
export async function getLeaderboard(matchId, client = getPool()) {
  const res = await client.query(
    `SELECT
       u.name,
       SUM(COALESCE(p.points_awarded, 0))::int AS points,
       COUNT(p.id)::int AS predictions,
       MIN(p.created_at) AS first_prediction_at
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY u.id, u.name
     ORDER BY points DESC, first_prediction_at ASC`,
    [matchId]
  );

  return res.rows.map((row, index) => ({
    rank: index + 1,
    name: row.name,
    points: row.points,
    predictions: row.predictions,
  }));
}

/**
 * Score all unscored predictions for a finished over inside one transaction.
 * Safe to run twice: only updates rows where points_awarded IS NULL.
 */
export async function scoreCompletedOver(matchId, cycle, innings, over) {
  const client = await getPool().connect();
  let updatedCount = 0;

  try {
    await client.query('BEGIN');

    const runsRes = await client.query(
      `SELECT COALESCE(SUM(runs + extras), 0)::int AS total_runs
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over = $4`,
      [matchId, cycle, innings, over]
    );

    const totalRuns = runsRes.rows[0].total_runs;
    const actualBucket = getRunsBucket(totalRuns);

    const pendingRes = await client.query(
      `SELECT id, bucket
       FROM predictions
       WHERE match_id = $1
         AND cycle = $2
         AND innings = $3
         AND over = $4
         AND points_awarded IS NULL
       FOR UPDATE`,
      [matchId, cycle, innings, over]
    );

    for (const pred of pendingRes.rows) {
      const points = scorePrediction(pred.bucket, actualBucket);
      await client.query(
        `UPDATE predictions
         SET points_awarded = $2
         WHERE id = $1 AND points_awarded IS NULL`,
        [pred.id, points]
      );
      updatedCount += 1;
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (updatedCount > 0) {
    const leaderboard = await getLeaderboard(matchId);
    matchEvents.emit('leaderboard', { matchId, leaderboard });
  }

  return updatedCount;
}

/**
 * Find any complete overs (>= 6 legal balls) that still have unscored predictions
 * and score them idempotently. Safe to run on server startup or multiple times.
 */
export async function scoreMissedOvers() {
  const res = await getPool().query(
    `SELECT DISTINCT p.match_id, p.cycle, p.innings, p.over
     FROM predictions p
     WHERE p.points_awarded IS NULL
       AND (
         SELECT COUNT(*)
         FROM balls b
         WHERE b.match_id = p.match_id
           AND b.cycle = p.cycle
           AND b.innings = p.innings
           AND b.over = p.over
           AND b.is_legal = true
       ) >= 6`
  );

  let totalScored = 0;
  for (const row of res.rows) {
    totalScored += await scoreCompletedOver(
      row.match_id,
      row.cycle,
      row.innings,
      row.over
    );
  }
  return totalScored;
}
