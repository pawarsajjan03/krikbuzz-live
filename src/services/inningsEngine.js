import { ALL_PLAYER_NAMES, CONFIGURED_TEAMS, getInningsTeams } from '../config/matchConfig.js';
import { computeScoreboard, MAX_LEGAL_BALLS } from './scoreboard.js';

export const MAX_OVERS_PER_BOWLER = 4;

function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function nextAvailableBatter(batters, startIdx, excluded) {
  for (let i = startIdx; i < batters.length; i += 1) {
    if (!excluded.has(batters[i])) {
      return { name: batters[i], nextIdx: i + 1 };
    }
  }
  for (const name of batters) {
    if (!excluded.has(name)) {
      return { name, nextIdx: batters.length };
    }
  }
  return { name: null, nextIdx: batters.length };
}

export function isLegacyBall(ball) {
  const team = ball?.batting_team ?? ball?.battingTeam ?? null;
  if (team === null || !CONFIGURED_TEAMS.includes(team)) return true;

  const batsman = ball?.batsman ?? null;
  const bowler = ball?.bowler ?? null;
  if (!batsman || !ALL_PLAYER_NAMES.includes(batsman)) return true;
  if (!bowler || !ALL_PLAYER_NAMES.includes(bowler)) return true;

  const nonStriker = ball?.non_striker ?? ball?.nonStriker ?? null;
  if (nonStriker !== null && nonStriker !== '' && !ALL_PLAYER_NAMES.includes(nonStriker)) {
    return true;
  }

  return false;
}

export function isRunOutBall(ball) {
  const text = ball?.dismissal_text ?? ball?.dismissalText ?? '';
  return /^run\s+out\b/i.test(String(text).trim());
}

/**
 * Pure helper computing innings 2 chase target, remaining balls, required run rate,
 * and human-readable status line. Returns null when not in a chase.
 */
export function computeChaseInfo({
  innings = 1,
  runs = 0,
  wickets = 0,
  legalBalls = 0,
  target = null,
  battingTeam = '',
  bowlingTeam = '',
} = {}) {
  if (innings !== 2 || !Number.isInteger(target) || target <= 0) {
    return null;
  }

  const runsNeeded = Math.max(0, target - runs);
  const ballsRemaining = Math.max(0, MAX_LEGAL_BALLS - legalBalls);
  const requiredRunRate =
    runsNeeded === 0
      ? 0
      : ballsRemaining > 0
        ? Number((runsNeeded / (ballsRemaining / 6)).toFixed(2))
        : null;

  let status;
  if (runs >= target) {
    const wktsLeft = Math.max(0, 10 - wickets);
    status = `${battingTeam} won by ${wktsLeft} wicket${wktsLeft === 1 ? '' : 's'}`;
  } else if (wickets >= 10 || ballsRemaining === 0) {
    if (runs === target - 1) {
      status = 'Match tied';
    } else {
      const margin = target - 1 - runs;
      status = `${bowlingTeam} won by ${margin} run${margin === 1 ? '' : 's'}`;
    }
  } else {
    status = `${battingTeam} need ${runsNeeded} from ${ballsRemaining}`;
  }

  return { target, runsNeeded, ballsRemaining, requiredRunRate, status };
}

/**
 * Pure function returning the result string for a finished previous cycle
 * (e.g. "Australia won by 4 wickets"), or null if incomplete/absent.
 */
export function computeLastMatchResult(prevCycleBalls = []) {
  if (!Array.isArray(prevCycleBalls) || prevCycleBalls.length === 0) {
    return null;
  }

  const inn1Balls = prevCycleBalls.filter((b) => b.innings === 1);
  const inn2Balls = prevCycleBalls.filter((b) => b.innings === 2);
  if (inn1Balls.length === 0 || inn2Balls.length === 0) {
    return null;
  }

  const inn1 = computeScoreboard(inn1Balls);
  const inn2 = computeScoreboard(inn2Balls);
  const target = inn1.runs + 1;
  const finished =
    inn2.wickets >= 10 ||
    inn2.legalBalls >= MAX_LEGAL_BALLS ||
    inn2.runs >= target;
  if (!finished) {
    return null;
  }

  const teamA = inn1Balls[0]?.batting_team || getInningsTeams(1).battingTeam;
  const teamB = inn2Balls[0]?.batting_team || getInningsTeams(2).battingTeam;
  const chase = computeChaseInfo({
    innings: 2,
    runs: inn2.runs,
    wickets: inn2.wickets,
    legalBalls: inn2.legalBalls,
    target,
    battingTeam: teamB,
    bowlingTeam: teamA,
  });

  return chase ? chase.status : null;
}

/**
 * Pure, restart-safe function that rebuilds striker, non-striker, bowler,
 * partnership, dismissed batters, and bowling over counts strictly from the
 * ordered balls array of a single (cycle, innings).
 */
export function deriveInningsState(balls = [], inningsOrConfig = 1, { target = null } = {}) {
  const safeBalls = Array.isArray(balls) ? balls : [];
  const config =
    typeof inningsOrConfig === 'object' && inningsOrConfig !== null
      ? inningsOrConfig
      : getInningsTeams(inningsOrConfig);

  const { battingTeam, bowlingTeam, batters, bowlers } = config;

  const batterStats = new Map();
  const bowlerStats = new Map();
  const dismissedSet = new Set();

  const ensureBatter = (name) => {
    if (!name) return null;
    let stat = batterStats.get(name);
    if (!stat) {
      stat = { name, runs: 0, balls: 0 };
      batterStats.set(name, stat);
    }
    return stat;
  };

  const ensureBowler = (name) => {
    if (!name) return null;
    let stat = bowlerStats.get(name);
    if (!stat) {
      stat = { name, legalBalls: 0, runs: 0, wickets: 0 };
      bowlerStats.set(name, stat);
    }
    return stat;
  };

  // Seed opening pair from batting order 1 & 2
  let striker = batters[0];
  let nonStriker = batters[1];
  let nextBatterIdx = 2;
  ensureBatter(striker);
  ensureBatter(nonStriker);

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let partnership = { runs: 0, balls: 0 };
  let currentBowlerName = null;
  let lastCompletedOverBowler = null;
  let lastOver = 0;
  let usedConfigRoster = true;
  let hasLegacy = false;

  for (const b of safeBalls) {
    if (!b) continue;
    if (isLegacyBall(b)) hasLegacy = true;
    const isLegal = Boolean(b.is_legal ?? b.isLegal);
    const isWicket = Boolean(b.is_wicket ?? b.isWicket);
    const batRuns = Number(b.runs || 0);
    const extraRuns = Number(b.extras || 0);
    const ballTotal = batRuns + extraRuns;
    const savedStriker = b.batsman;
    const savedNonStriker = b.non_striker ?? b.nonStriker ?? null;

    if (savedNonStriker) {
      // Modern rows record exact crease occupants; keep them authoritative
      striker = savedStriker;
      nonStriker = savedNonStriker;
      usedConfigRoster = batters.includes(striker) && batters.includes(nonStriker);
    } else if (savedStriker) {
      // Legacy rows without non_striker: still track stats safely
      striker = savedStriker;
      if (!batters.includes(savedStriker)) {
        usedConfigRoster = false;
      }
    }

    ensureBatter(striker);
    ensureBatter(nonStriker);

    const bBowler = b.bowler;
    currentBowlerName = bBowler || currentBowlerName;
    lastOver = b.over ?? lastOver;

    runs += ballTotal;
    if (isLegal) legalBalls += 1;

    partnership.runs += ballTotal;
    if (isLegal) partnership.balls += 1;

    const st = ensureBatter(striker);
    if (st) {
      st.runs += batRuns;
      if (isLegal) st.balls += 1;
    }

    const bw = ensureBowler(bBowler);
    if (bw) {
      bw.runs += ballTotal;
      if (isLegal) bw.legalBalls += 1;
      if (isWicket && !isRunOutBall(b)) bw.wickets += 1;
    }

    if (isWicket) {
      wickets += 1;
      const dismissedName =
        b.dismissed_batsman ?? b.dismissedBatsman ?? striker;
      if (dismissedName) dismissedSet.add(dismissedName);
      partnership = { runs: 0, balls: 0 };

      // Bring in the next batter who has never been dismissed and is not at the crease
      const excluded = new Set(dismissedSet);
      if (striker && striker !== dismissedName) excluded.add(striker);
      if (nonStriker && nonStriker !== dismissedName) excluded.add(nonStriker);

      const incoming = nextAvailableBatter(batters, nextBatterIdx, excluded);
      nextBatterIdx = incoming.nextIdx;

      if (incoming.name) {
        ensureBatter(incoming.name);
        if (dismissedName === nonStriker) {
          nonStriker = incoming.name;
        } else {
          striker = incoming.name;
        }
      }
    } else if (batRuns % 2 === 1) {
      // Odd runs off the bat rotate the strike
      [striker, nonStriker] = [nonStriker, striker];
    }

    // End of over swaps strike and locks out that bowler for the next over
    if (isLegal && legalBalls % 6 === 0) {
      [striker, nonStriker] = [nonStriker, striker];
      lastCompletedOverBowler = bBowler;
    }
  }

  // If the innings had pre-migration players not in the fictional roster,
  // expose the actual crease pair derived from those balls while keeping new balls clean.
  const strikerStat = striker ? ensureBatter(striker) : null;
  const nonStrikerStat = nonStriker ? ensureBatter(nonStriker) : null;
  const bowlerStat = currentBowlerName
    ? ensureBowler(currentBowlerName)
    : ensureBowler(bowlers[0]);

  const overInProgress = legalBalls % 6 !== 0;
  const inningsNumber =
    safeBalls.length > 0
      ? (safeBalls[0]?.innings ?? 1)
      : target !== null
        ? 2
        : typeof inningsOrConfig === 'number'
          ? inningsOrConfig
          : 1;
  const chase = computeChaseInfo({
    innings: inningsNumber,
    runs,
    wickets,
    legalBalls,
    target,
    battingTeam,
    bowlingTeam,
  });
  const targetReached = Boolean(chase && runs >= chase.target);
  const complete = wickets >= 10 || legalBalls >= MAX_LEGAL_BALLS || targetReached;

  return {
    battingTeam,
    bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: legalBalls > 0 ? Number((runs / (legalBalls / 6)).toFixed(2)) : 0,
    complete,
    target: chase?.target ?? null,
    requiredRunRate: chase?.requiredRunRate ?? null,
    ballsRemaining: chase?.ballsRemaining ?? null,
    chaseStatus: chase?.status ?? null,
    striker: strikerStat
      ? { name: strikerStat.name, runs: strikerStat.runs, balls: strikerStat.balls }
      : null,
    nonStriker: nonStrikerStat
      ? { name: nonStrikerStat.name, runs: nonStrikerStat.runs, balls: nonStrikerStat.balls }
      : null,
    bowler: bowlerStat
      ? {
          name: bowlerStat.name,
          overs: formatOvers(bowlerStat.legalBalls),
          runs: bowlerStat.runs,
          wickets: bowlerStat.wickets,
        }
      : null,
    partnership,
    dismissedSet,
    nextBatterIdx,
    activeOverBowler: overInProgress ? currentBowlerName : null,
    lastCompletedOverBowler,
    bowlerStats,
    usedConfigRoster,
    hasLegacy,
    lastOver,
    batters,
    bowlers,
  };
}

/**
 * Pick the next legal bowler respecting:
 * - max 4 overs (24 legal balls) per bowler
 * - never the same bowler in two consecutive overs
 * - keeps the same bowler throughout an unfinished over
 */
export function selectNextBowler(state, targetOver) {
  const { bowlers, bowlerStats, activeOverBowler, lastCompletedOverBowler } = state;

  if (
    activeOverBowler &&
    bowlers.includes(activeOverBowler)
  ) {
    const stat = bowlerStats.get(activeOverBowler);
    if (!stat || stat.legalBalls < MAX_OVERS_PER_BOWLER * 6) {
      return activeOverBowler;
    }
  }

  const eligible = bowlers.filter((name) => {
    if (name === lastCompletedOverBowler) return false;
    const legal = bowlerStats.get(name)?.legalBalls || 0;
    return legal < MAX_OVERS_PER_BOWLER * 6;
  });

  const pool = eligible.length > 0
    ? eligible
    : bowlers.filter((name) => (bowlerStats.get(name)?.legalBalls || 0) < MAX_OVERS_PER_BOWLER * 6);

  if (pool.length === 0) {
    return bowlers[targetOver % bowlers.length];
  }

  // Pick bowler with fewest legal balls so all 20 overs distribute naturally across 6 bowlers
  pool.sort((a, b) => {
    const diff = (bowlerStats.get(a)?.legalBalls || 0) - (bowlerStats.get(b)?.legalBalls || 0);
    if (diff !== 0) return diff;
    return bowlers.indexOf(a) - bowlers.indexOf(b);
  });

  return pool[0];
}
