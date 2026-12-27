import { getInningsTeams, MATCH_CONFIG, TEAM_COLORS } from '../config/matchConfig.js';
import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { generateAndSaveCommentary } from './commentary.js';
import { deriveInningsState, isLegacyBall, selectNextBowler } from './inningsEngine.js';
import { getLastMatchResult } from './matchState.js';
import { scoreCompletedOver } from './predictions.js';
import { computeScoreboard, MAX_LEGAL_BALLS } from './scoreboard.js';
import { generateAndSaveInningsSummary } from './summary.js';

// Realistic delivery distribution (~170 runs / ~4 wickets per 20-over T20 innings):
// ~4% extras (wides / no-balls); among legal balls: ~36% dot, 31% 1, 10% 2, 3% 3, 12.5% 4, 4.3% 6, 3.2% wicket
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

/**
 * Pick a realistic cricket dismissal type: bowled, caught, lbw, or run out.
 */
export function pickDismissal({
  bowler,
  striker,
  fielders = [],
  roll = Math.random(),
  fielderIdx = null,
}) {
  const pickFielder = () => {
    if (!fielders.length) return bowler;
    const idx =
      fielderIdx !== null
        ? Math.abs(fielderIdx) % fielders.length
        : Math.floor(Math.random() * fielders.length);
    return fielders[idx];
  };

  if (roll < 0.25) {
    return { dismissedBatsman: striker, dismissalText: `b ${bowler}` };
  }
  if (roll < 0.72) {
    const fielder = pickFielder();
    const dismissalText =
      fielder === bowler ? `c & b ${bowler}` : `c ${fielder} b ${bowler}`;
    return { dismissedBatsman: striker, dismissalText };
  }
  if (roll < 0.90) {
    return { dismissedBatsman: striker, dismissalText: `lbw b ${bowler}` };
  }
  const fielder = pickFielder();
  return { dismissedBatsman: striker, dismissalText: `run out (${fielder})` };
}

let simulatorTimer = null;
let isTickRunning = false;

/**
 * Ensure the always-live match row with id "demo" exists and keep its fictional
 * title, teams, venue, and format updated on startup (never resets seq/cycle/innings).
 */
export async function ensureDemoMatch() {
  await getPool().query(
    `INSERT INTO matches (
       id, title, status, venue, team_a, team_b, format, current_innings, current_over
     )
     VALUES ($1, $2, 'live', $3, $4, $5, $6, 1, 0)
     ON CONFLICT (id) DO UPDATE SET
       title = EXCLUDED.title,
       venue = EXCLUDED.venue,
       team_a = EXCLUDED.team_a,
       team_b = EXCLUDED.team_b,
       format = EXCLUDED.format`,
    [
      MATCH_CONFIG.id,
      MATCH_CONFIG.title,
      MATCH_CONFIG.venue,
      MATCH_CONFIG.teamA.name,
      MATCH_CONFIG.teamB.name,
      MATCH_CONFIG.format,
    ]
  );
}

/**
 * Map a database ball row to the public API/WS ball shape (additive fields only).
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
    nonStriker: row.non_striker ?? null,
    bowler: row.bowler,
    battingTeam: row.batting_team ?? null,
    runs: row.runs,
    extras: row.extras,
    isLegal: row.is_legal,
    isWicket: row.is_wicket,
    dismissedBatsman: row.dismissed_batsman ?? null,
    dismissalText: row.dismissal_text ?? null,
    commentary: row.commentary,
    createdAt: row.created_at,
  };
}

/**
 * Generate and save the next ball for a match inside a transaction.
 * Locks the match row with FOR UPDATE so concurrent writers cannot collide on seq.
 * Rebuilds batters and bowler from DB balls via deriveInningsState() (restart-safe).
 */
export async function generateNextBall(matchId) {
  const client = await getPool().connect();
  let savedRow;
  let scoreAfter;
  let stateAfter;
  let matchMeta;
  let overFinished = false;

  try {
    await client.query('BEGIN');

    const matchRes = await client.query(
      `SELECT id, title, venue, team_a, team_b, format,
              current_cycle, current_innings, current_over, last_seq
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
    matchMeta = {
      title: match.title || MATCH_CONFIG.title,
      venue: match.venue || MATCH_CONFIG.venue,
      format: match.format || MATCH_CONFIG.format,
    };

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
      `SELECT seq, cycle, innings, over, ball_in_over, batsman, non_striker, bowler,
              batting_team, runs, extras, is_legal, is_wicket, dismissed_batsman, dismissal_text
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, cycle]
    );

    const existingBalls = ballsRes.rows;
    const currentScore = computeScoreboard(existingBalls);
    const currentInningsBalls = existingBalls.filter(
      (b) => b.innings === currentScore.innings
    );
    const currentInningsHasLegacy = currentInningsBalls.some(isLegacyBall);

    const inn1BallsBefore = existingBalls.filter((b) => b.innings === 1);
    const prevTarget =
      currentScore.innings === 2 && inn1BallsBefore.length > 0
        ? computeScoreboard(inn1BallsBefore).runs + 1
        : null;
    const inningsEnded =
      currentScore.wickets >= 10 ||
      currentScore.legalBalls >= MAX_LEGAL_BALLS ||
      (currentScore.innings === 2 && prevTarget !== null && currentScore.runs >= prevTarget);

    let innings = currentScore.innings;
    let inningsBalls = currentInningsBalls;

    if (currentInningsHasLegacy) {
      // Close legacy innings (batting_team NULL) and start a fresh cycle with the new engine
      cycle = Math.max(cycle, match.current_cycle ?? 1) + 1;
      innings = 1;
      inningsBalls = [];
    } else if (inningsEnded) {
      if (innings === 1) {
        innings = 2;
      } else {
        innings = 1;
        cycle += 1;
      }
      inningsBalls = [];
    }

    const teams = getInningsTeams(innings);
    const activeInn1Balls =
      !currentInningsHasLegacy && innings === 2
        ? inn1BallsBefore
        : [];
    const target =
      innings === 2 && activeInn1Balls.length > 0
        ? computeScoreboard(activeInn1Balls).runs + 1
        : null;
    const engineState = deriveInningsState(inningsBalls, teams, { target });
    const legalBallsInInnings = engineState.legalBalls;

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

    // Pick striker/non-striker from derived state, safely resetting if old pre-migration names exist
    let striker = engineState.striker?.name;
    let nonStriker = engineState.nonStriker?.name;
    if (!engineState.usedConfigRoster || !striker || !nonStriker) {
      const available = teams.batters.filter((n) => !engineState.dismissedSet.has(n));
      striker = available[0] || teams.batters[0];
      nonStriker = available[1] || teams.batters[1];
    }

    const bowler = selectNextBowler(engineState, over);
    const dismissal = outcome.isWicket
      ? pickDismissal({ bowler, striker, fielders: teams.fielders })
      : null;
    const dismissedBatsman = dismissal ? dismissal.dismissedBatsman : null;
    const dismissalText = dismissal ? dismissal.dismissalText : null;

    const insertRes = await client.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over, ball_in_over,
         batsman, non_striker, bowler, batting_team,
         runs, extras, is_legal, is_wicket, dismissed_batsman, dismissal_text, commentary
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NULL)
       RETURNING *`,
      [
        matchId,
        nextSeq,
        cycle,
        innings,
        over,
        ballInOver,
        striker,
        nonStriker,
        bowler,
        teams.battingTeam,
        outcome.runs,
        outcome.extras,
        outcome.isLegal,
        outcome.isWicket,
        dismissedBatsman,
        dismissalText,
      ]
    );

    savedRow = insertRes.rows[0];
    const updatedInningsBalls = [...inningsBalls, savedRow];
    scoreAfter = computeScoreboard(updatedInningsBalls);
    stateAfter = deriveInningsState(updatedInningsBalls, teams, { target });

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
  const lastResult = await getLastMatchResult(matchId, savedRow.cycle ?? 1).catch(() => null);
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
    title: matchMeta.title,
    venue: matchMeta.venue,
    format: matchMeta.format,
    battingTeam: stateAfter.battingTeam,
    bowlingTeam: stateAfter.bowlingTeam,
    striker: stateAfter.striker,
    nonStriker: stateAfter.nonStriker,
    bowler: stateAfter.bowler,
    partnership: stateAfter.partnership,
    target: stateAfter.target,
    requiredRunRate: stateAfter.requiredRunRate,
    ballsRemaining: stateAfter.ballsRemaining,
    chaseStatus: stateAfter.chaseStatus,
    lastResult,
    teamColors: TEAM_COLORS,
  });

  generateAndSaveCommentary(ball, scoreAfter).catch((err) =>
    console.error('Commentary generation failed:', err.message)
  );

  if (overFinished) {
    scoreCompletedOver(matchId, savedRow.cycle, savedRow.innings, savedRow.over).catch(
      (err) => console.error('Over scoring failed:', err.message)
    );
  }

  if (stateAfter.complete) {
    generateAndSaveInningsSummary(matchId, savedRow.cycle, savedRow.innings).catch(
      (err) => console.error('Innings summary failed:', err.message)
    );
  }

  return ball;
}

/**
 * Start the single always-live simulator loop for the match with id "demo".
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
