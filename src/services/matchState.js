import { getPool } from '../db/pool.js';
import { computeScoreboard } from './scoreboard.js';

/**
 * Single source of truth for a match's current cycle, innings, over, and scoreboard.
 * Reads from the NEWEST ball in `balls`, falling back to `matches` only if no balls exist.
 */
export async function getCurrentState(matchId, client = getPool()) {
  const matchRes = await client.query(
    `SELECT id, title, status, current_cycle, current_innings, current_over
     FROM matches
     WHERE id = $1`,
    [matchId]
  );

  if (matchRes.rowCount === 0) {
    return null;
  }

  const match = matchRes.rows[0];
  const latestRes = await client.query(
    `SELECT seq, cycle, innings, over
     FROM balls
     WHERE match_id = $1
     ORDER BY seq DESC
     LIMIT 1`,
    [matchId]
  );

  if (latestRes.rowCount === 0) {
    const cycle = match.current_cycle ?? 1;
    const innings = match.current_innings ?? 1;
    const over = match.current_over ?? 0;
    return {
      match,
      cycle,
      innings,
      over,
      balls: [],
      score: {
        cycle,
        innings,
        over,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        overs: '0.0',
        runRate: 0,
      },
    };
  }

  const latest = latestRes.rows[0];
  const cycle = latest.cycle ?? 1;
  const innings = latest.innings;
  const over = latest.over;

  const ballsRes = await client.query(
    `SELECT seq, cycle, innings, over, ball_in_over, batsman, bowler, runs, extras, is_legal, is_wicket
     FROM balls
     WHERE match_id = $1 AND cycle = $2 AND innings = $3
     ORDER BY seq ASC`,
    [matchId, cycle, innings]
  );

  const balls = ballsRes.rows;
  const score = computeScoreboard(balls);

  return {
    match,
    cycle,
    innings,
    over,
    balls,
    score: {
      ...score,
      cycle,
      innings,
      over,
    },
  };
}
