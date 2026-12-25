export const MAX_OVERS = 20;
export const MAX_LEGAL_BALLS = MAX_OVERS * 6;

/**
 * Return the contiguous tail of balls belonging to the current active innings.
 * This allows infinite match cycles (innings 1 -> 2 -> 1...) without mixing old cycles.
 */
export function getCurrentInningsBalls(balls) {
  if (!balls || balls.length === 0) {
    return [];
  }

  const latest = balls[balls.length - 1];
  const latestInnings = latest.innings;
  const latestCycle = latest.cycle ?? 1;
  const active = [];
  for (let i = balls.length - 1; i >= 0; i -= 1) {
    const bCycle = balls[i].cycle ?? 1;
    if (balls[i].innings !== latestInnings || bCycle !== latestCycle) {
      break;
    }
    active.push(balls[i]);
  }
  active.reverse();
  return active;
}

/**
 * Pure function to compute scoreboard metrics from a list of balls.
 * Counts legal balls only for overs ("over.ball") and decimal run rate.
 */
export function computeScoreboard(balls) {
  const activeBalls = getCurrentInningsBalls(balls);
  if (activeBalls.length === 0) {
    return {
      cycle: 1,
      innings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      runRate: 0,
    };
  }

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  for (const ball of activeBalls) {
    runs += Number(ball.runs || 0) + Number(ball.extras || 0);
    if (ball.is_wicket ?? ball.isWicket) {
      wickets += 1;
    }
    if (ball.is_legal ?? ball.isLegal) {
      legalBalls += 1;
    }
  }

  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInOver = legalBalls % 6;
  const oversDecimal = legalBalls / 6;
  const runRate = oversDecimal > 0 ? Number((runs / oversDecimal).toFixed(2)) : 0;

  return {
    cycle: activeBalls[0].cycle ?? 1,
    innings: activeBalls[0].innings,
    runs,
    wickets,
    legalBalls,
    overs: `${completedOvers}.${ballsInOver}`,
    runRate,
  };
}
