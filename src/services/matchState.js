import { getInningsTeams, MATCH_CONFIG, TEAM_COLORS } from '../config/matchConfig.js';
import { getPool } from '../db/pool.js';
import { computeLastMatchResult, deriveInningsState } from './inningsEngine.js';
import { computeScoreboard } from './scoreboard.js';

export async function getLastMatchResult(matchId, currentCycle, client = getPool()) {
  if (!Number.isInteger(currentCycle) || currentCycle <= 1) {
    return null;
  }

  const prevRes = await client.query(
    `SELECT innings, batting_team, runs, extras, is_legal, is_wicket
     FROM balls
     WHERE match_id = $1 AND cycle = $2
     ORDER BY seq ASC`,
    [matchId, currentCycle - 1]
  );

  return computeLastMatchResult(prevRes.rows);
}

/**
 * Single source of truth for a match's current cycle, innings, over, scoreboard,
 * and crease state (striker, non-striker, bowler, partnership).
 * Reads from the NEWEST ball in `balls`, falling back to `matches` only if no balls exist.
 */
export async function getCurrentState(matchId, client = getPool()) {
  const matchRes = await client.query(
    `SELECT id, title, status, venue, team_a, team_b, format,
            current_cycle, current_innings, current_over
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

  const isDemo = match.id === MATCH_CONFIG.id;
  const venue = match.venue || (isDemo ? MATCH_CONFIG.venue : null);
  const format = match.format || (isDemo ? MATCH_CONFIG.format : 'T20');
  const title = match.title || MATCH_CONFIG.title;
  const toss = isDemo ? MATCH_CONFIG.toss : null;

  if (latestRes.rowCount === 0) {
    const cycle = match.current_cycle ?? 1;
    const innings = match.current_innings ?? 1;
    const over = match.current_over ?? 0;
    const emptyEngine = deriveInningsState([], innings);
    return {
      match,
      cycle,
      innings,
      over,
      balls: [],
      title,
      venue,
      format,
      toss,
      teamColors: TEAM_COLORS,
      battingTeam: emptyEngine.battingTeam,
      bowlingTeam: emptyEngine.bowlingTeam,
      striker: emptyEngine.striker,
      nonStriker: emptyEngine.nonStriker,
      bowler: emptyEngine.bowler,
      partnership: emptyEngine.partnership,
      lastResult: null,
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
    `SELECT seq, cycle, innings, over, ball_in_over, batsman, non_striker, bowler,
            batting_team, runs, extras, is_legal, is_wicket, dismissed_batsman, dismissal_text
     FROM balls
     WHERE match_id = $1 AND cycle = $2 AND innings = $3
     ORDER BY seq ASC`,
    [matchId, cycle, innings]
  );

  const balls = ballsRes.rows;
  const score = computeScoreboard(balls);
  const teams = getInningsTeams(innings);

  let target = null;
  if (innings === 2) {
    const inn1Res = await client.query(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(runs + extras), 0)::int AS total_runs
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = 1`,
      [matchId, cycle]
    );
    if (inn1Res.rows[0].cnt > 0) {
      target = inn1Res.rows[0].total_runs + 1;
    }
  }

  const [engine, lastResult] = await Promise.all([
    Promise.resolve(deriveInningsState(balls, teams, { target })),
    getLastMatchResult(matchId, cycle, client),
  ]);

  return {
    match,
    cycle,
    innings,
    over,
    balls,
    title,
    venue,
    format,
    toss,
    teamColors: TEAM_COLORS,
    battingTeam: balls[balls.length - 1]?.batting_team || engine.battingTeam,
    bowlingTeam: engine.bowlingTeam,
    striker: engine.striker,
    nonStriker: engine.nonStriker,
    bowler: engine.bowler,
    partnership: engine.partnership,
    target: engine.target,
    requiredRunRate: engine.requiredRunRate,
    ballsRemaining: engine.ballsRemaining,
    chaseStatus: engine.chaseStatus,
    lastResult,
    score: {
      ...score,
      cycle,
      innings,
      over,
    },
  };
}
