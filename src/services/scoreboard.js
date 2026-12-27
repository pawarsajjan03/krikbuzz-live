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

function formatOverString(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

/**
 * Pure function computing a full batting, bowling, extras, fall-of-wickets,
 * and current-over scorecard from balls of a single (cycle, innings).
 * Reuses computeScoreboard() so totals always match GET /api/matches.
 */
export function computeScorecard(
  balls,
  {
    matchId = 'demo',
    cycle = 1,
    innings = 1,
    battingTeam = null,
    bowlingTeam = null,
    battingOrder = [],
    target = null,
  } = {}
) {
  const list = balls || [];
  const totalSummary = computeScoreboard(list);
  const total = {
    runs: totalSummary.runs,
    wickets: totalSummary.wickets,
    overs: totalSummary.overs,
    runRate: totalSummary.runRate,
    legalBalls: totalSummary.legalBalls,
  };

  const targetReached =
    innings === 2 && Number.isInteger(target) && target > 0 && total.runs >= target;
  const complete =
    total.wickets >= 10 || total.legalBalls >= MAX_LEGAL_BALLS || targetReached;

  const battingMap = new Map();
  const bowlingMap = new Map();
  const overTracker = new Map(); // `${bowler}:${over}` -> { bowler, legalBalls, runs }
  const fallOfWickets = [];
  const dismissedBatters = new Set();

  let wides = 0;
  let noBalls = 0;
  let totalExtras = 0;
  let cumRuns = 0;
  let cumLegal = 0;
  let wicketCount = 0;

  function ensureBatter(name) {
    let entry = battingMap.get(name);
    if (!entry) {
      entry = {
        name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        out: false,
        dismissal: 'not out',
      };
      battingMap.set(name, entry);
    }
    return entry;
  }

  function ensureBowler(name) {
    let entry = bowlingMap.get(name);
    if (!entry) {
      entry = {
        name,
        legalBalls: 0,
        maidens: 0,
        runs: 0,
        wickets: 0,
        wides: 0,
        noBalls: 0,
      };
      bowlingMap.set(name, entry);
    }
    return entry;
  }

  for (const b of list) {
    const isLegal = Boolean(b.is_legal ?? b.isLegal);
    const isWicket = Boolean(b.is_wicket ?? b.isWicket);
    const batRuns = Number(b.runs || 0);
    const extraRuns = Number(b.extras || 0);
    const ballTotal = batRuns + extraRuns;

    cumRuns += ballTotal;
    if (isLegal) cumLegal += 1;
    totalExtras += extraRuns;

    const batter = ensureBatter(b.batsman);
    batter.runs += batRuns;
    if (isLegal) {
      batter.balls += 1;
      if (batRuns === 4) batter.fours += 1;
      if (batRuns === 6) batter.sixes += 1;
    }

    const bowler = ensureBowler(b.bowler);
    bowler.runs += ballTotal;
    if (isLegal) bowler.legalBalls += 1;
    if (!isLegal) {
      if (batRuns === 0) {
        wides += extraRuns;
        bowler.wides += 1;
      } else {
        noBalls += extraRuns;
        bowler.noBalls += 1;
      }
    }

    const overKey = `${b.bowler}:${b.over}`;
    let ov = overTracker.get(overKey);
    if (!ov) {
      ov = { bowler: b.bowler, legalBalls: 0, runs: 0 };
      overTracker.set(overKey, ov);
    }
    if (isLegal) ov.legalBalls += 1;
    ov.runs += ballTotal;

    if (isWicket) {
      const dismissalText =
        b.dismissal_text ?? b.dismissalText ?? `b ${b.bowler}`;
      const isRunOut = /^run\s+out\b/i.test(String(dismissalText).trim());
      if (!isRunOut) {
        bowler.wickets += 1;
      }
      const dismissedName =
        b.dismissed_batsman ?? b.dismissedBatsman ?? b.batsman;
      const dismissed = ensureBatter(dismissedName);
      dismissed.out = true;
      dismissed.dismissal = dismissalText;

      if (!dismissedBatters.has(dismissedName)) {
        dismissedBatters.add(dismissedName);
        wicketCount += 1;
        fallOfWickets.push({
          wicket: wicketCount,
          runs: cumRuns,
          over: formatOverString(cumLegal),
          batsman: dismissedName,
        });
      }
    }
  }

  for (const ov of overTracker.values()) {
    if (ov.legalBalls === 6 && ov.runs === 0) {
      const bowler = bowlingMap.get(ov.bowler);
      if (bowler) bowler.maidens += 1;
    }
  }

  const batting = [...battingMap.values()].map((bat) => ({
    ...bat,
    strikeRate:
      bat.balls > 0 ? Number(((bat.runs / bat.balls) * 100).toFixed(2)) : 0,
  }));

  const bowling = [...bowlingMap.values()].map((bowl) => ({
    name: bowl.name,
    overs: formatOverString(bowl.legalBalls),
    maidens: bowl.maidens,
    runs: bowl.runs,
    wickets: bowl.wickets,
    economy:
      bowl.legalBalls > 0
        ? Number((bowl.runs / (bowl.legalBalls / 6)).toFixed(2))
        : 0,
    wides: bowl.wides,
    noBalls: bowl.noBalls,
  }));

  const latestOver = list.length > 0 ? list[list.length - 1].over : 0;
  const currentOver = list
    .filter((b) => b.over === latestOver)
    .map((b) => ({
      seq: b.seq,
      over: b.over,
      ball: b.ball_in_over ?? b.ball,
      batsman: b.batsman,
      bowler: b.bowler,
      runs: Number(b.runs || 0),
      extras: Number(b.extras || 0),
      isLegal: Boolean(b.is_legal ?? b.isLegal),
      isWicket: Boolean(b.is_wicket ?? b.isWicket),
      dismissedBatsman: b.dismissed_batsman ?? b.dismissedBatsman ?? null,
      dismissalText: b.dismissal_text ?? b.dismissalText ?? null,
      nonStriker: b.non_striker ?? b.nonStriker ?? null,
    }));

  const battedNames = new Set(batting.map((b) => b.name));
  const yetToBat = Array.isArray(battingOrder)
    ? battingOrder.filter((name) => !battedNames.has(name))
    : [];

  return {
    matchId,
    cycle,
    innings,
    ...(battingTeam ? { battingTeam } : {}),
    ...(bowlingTeam ? { bowlingTeam } : {}),
    ...(target !== null ? { target } : {}),
    complete,
    total,
    batting,
    yetToBat,
    bowling,
    extras: {
      wides,
      noBalls,
      total: totalExtras,
    },
    fallOfWickets,
    currentOver,
  };
}
