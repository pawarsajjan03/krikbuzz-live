import { isLegacyBall } from './inningsEngine.js';
import { computeScoreboard, MAX_LEGAL_BALLS } from './scoreboard.js';

export const POWERPLAY_OVERS = 6;
export const POWERPLAY_LEGAL_BALLS = POWERPLAY_OVERS * 6;

function formatOverString(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function filterModernBalls(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((b) => b && !isLegacyBall(b));
}

function buildWormPoints(balls) {
  const points = [{ legalBall: 0, cumulativeRuns: 0, wicket: false }];
  let cumRuns = 0;
  let legalBall = 0;

  for (const b of balls) {
    const isLegal = Boolean(b.is_legal ?? b.isLegal);
    const isWicket = Boolean(b.is_wicket ?? b.isWicket);
    cumRuns += Number(b.runs || 0) + Number(b.extras || 0);

    if (isLegal) {
      legalBall += 1;
      points.push({ legalBall, cumulativeRuns: cumRuns, wicket: isWicket });
    } else {
      const last = points[points.length - 1];
      last.cumulativeRuns = cumRuns;
      if (isWicket) last.wicket = true;
    }
  }

  return points;
}

/**
 * Pure function computing real match analysis strictly from stored database balls.
 * Legacy rows (batting_team NULL) are skipped safely without crashing.
 * Extras (wides and no-balls) count once inside the active over and active partnership.
 */
export function computeAnalysis(
  inningsBallsRaw = [],
  otherInningsBallsRaw = [],
  {
    matchId = 'demo',
    cycle = 1,
    innings = 1,
    battingTeam = null,
    otherTeam = null,
    target = null,
  } = {}
) {
  const balls = filterModernBalls(inningsBallsRaw);
  const otherBalls = filterModernBalls(otherInningsBallsRaw);

  const score = computeScoreboard(balls);
  const total = {
    runs: score.runs,
    wickets: score.wickets,
    overs: score.overs,
    runRate: score.runRate,
    legalBalls: score.legalBalls,
  };
  const targetReached =
    innings === 2 && Number.isInteger(target) && target > 0 && total.runs >= target;
  const complete =
    total.wickets >= 10 || total.legalBalls >= MAX_LEGAL_BALLS || targetReached;

  const overMap = new Map();
  const batterRuns = new Map();
  const fiftyDone = new Set();
  const hundredDone = new Set();
  const milestones = [];
  const partnerships = [];

  let cumRuns = 0;
  let cumLegal = 0;
  let wicketCount = 0;
  let ppRuns = 0;
  let ppWickets = 0;

  let activePair = null;
  let partRuns = 0;
  let partBalls = 0;

  for (const b of balls) {
    const isLegal = Boolean(b.is_legal ?? b.isLegal);
    const isWicket = Boolean(b.is_wicket ?? b.isWicket);
    const batRuns = Number(b.runs || 0);
    const extraRuns = Number(b.extras || 0);
    const ballTotal = batRuns + extraRuns;
    const overIdx = Number(b.over ?? 0);

    cumRuns += ballTotal;
    if (isLegal) cumLegal += 1;

    // Powerplay = first 6 overs (over index 0..5)
    if (overIdx < POWERPLAY_OVERS) {
      ppRuns += ballTotal;
      if (isWicket) ppWickets += 1;
    }

    // Per-over totals
    let ov = overMap.get(overIdx);
    if (!ov) {
      ov = {
        over: overIdx + 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        bowler: b.bowler || '',
        inProgress: false,
      };
      overMap.set(overIdx, ov);
    }
    ov.runs += ballTotal;
    if (isWicket) ov.wickets += 1;
    if (isLegal) ov.legalBalls += 1;
    if (b.bowler) ov.bowler = b.bowler;

    // Milestones (50 / 100 off the bat)
    if (b.batsman) {
      const prev = batterRuns.get(b.batsman) || 0;
      const next = prev + batRuns;
      batterRuns.set(b.batsman, next);
      if (prev < 50 && next >= 50 && !fiftyDone.has(b.batsman)) {
        fiftyDone.add(b.batsman);
        milestones.push({
          batter: b.batsman,
          type: 'fifty',
          over: formatOverString(cumLegal),
        });
      }
      if (prev < 100 && next >= 100 && !hundredDone.has(b.batsman)) {
        hundredDone.add(b.batsman);
        milestones.push({
          batter: b.batsman,
          type: 'hundred',
          over: formatOverString(cumLegal),
        });
      }
    }

    // Partnerships (extras counted once in the active partnership)
    const nonStriker = b.non_striker ?? b.nonStriker ?? null;
    if (!activePair && b.batsman) {
      activePair = nonStriker ? [b.batsman, nonStriker] : [b.batsman];
    }
    partRuns += ballTotal;
    if (isLegal) partBalls += 1;

    if (isWicket) {
      wicketCount += 1;
      partnerships.push({
        wicket: wicketCount,
        batters: activePair || [b.batsman || 'Batter'],
        runs: partRuns,
        balls: partBalls,
      });
      activePair = null;
      partRuns = 0;
      partBalls = 0;
    }
  }

  // Append current unbroken partnership (skip if innings already ended all out with 0 runs since last wicket)
  if (balls.length > 0 && (partRuns > 0 || partBalls > 0 || total.wickets < 10)) {
    const last = balls[balls.length - 1];
    const lastNonStriker = last.non_striker ?? last.nonStriker ?? null;
    const batters =
      activePair || (lastNonStriker ? [last.batsman, lastNonStriker] : [last.batsman]);
    partnerships.push({
      wicket: null,
      batters,
      runs: partRuns,
      balls: partBalls,
    });
  }

  const oversRaw = [...overMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, ov]) => ov);

  if (oversRaw.length > 0) {
    const lastOv = oversRaw[oversRaw.length - 1];
    lastOv.inProgress = !complete && lastOv.legalBalls < 6;
  }

  // Per-over cumulative run rate & required run rate (innings 2 only)
  const rates = [];
  let runningRuns = 0;
  let runningLegal = 0;
  for (const ov of oversRaw) {
    runningRuns += ov.runs;
    runningLegal += ov.legalBalls;
    const runRate =
      runningLegal > 0
        ? Number((runningRuns / (runningLegal / 6)).toFixed(2))
        : 0;
    let requiredRunRate = null;
    if (innings === 2 && Number.isInteger(target) && target > 0) {
      const needed = Math.max(0, target - runningRuns);
      const ballsLeft = Math.max(0, MAX_LEGAL_BALLS - runningLegal);
      requiredRunRate =
        needed === 0
          ? 0
          : ballsLeft > 0
            ? Number((needed / (ballsLeft / 6)).toFixed(2))
            : null;
    }
    rates.push({
      over: ov.over,
      runRate,
      requiredRunRate,
    });
  }

  const powerplay = {
    overs: POWERPLAY_OVERS,
    runs: ppRuns,
    wickets: ppWickets,
    complete: total.legalBalls >= POWERPLAY_LEGAL_BALLS || complete,
  };

  return {
    matchId,
    cycle,
    innings,
    battingTeam,
    otherTeam,
    target: innings === 2 ? target : null,
    complete,
    total,
    overs: oversRaw,
    worm: {
      selected: buildWormPoints(balls),
      other: buildWormPoints(otherBalls),
    },
    rates,
    partnerships,
    powerplay,
    milestones,
  };
}
