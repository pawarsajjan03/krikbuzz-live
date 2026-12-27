import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getInningsTeams, MATCH_CONFIG } from '../src/config/matchConfig.js';
import {
  computeChaseInfo,
  computeLastMatchResult,
  deriveInningsState,
  MAX_OVERS_PER_BOWLER,
  selectNextBowler,
} from '../src/services/inningsEngine.js';
import { computeScoreboard, computeScorecard, MAX_LEGAL_BALLS } from '../src/services/scoreboard.js';
import { pickDismissal } from '../src/services/simulator.js';

function simulateFullInnings({ innings = 1, outcomes = [] } = {}) {
  const teams = getInningsTeams(innings);
  const balls = [];
  let seq = 0;

  for (let i = 0; i < 300; i += 1) {
    const state = deriveInningsState(balls, teams);
    if (state.complete) break;

    const outcome = outcomes[i] ?? { runs: 1, extras: 0, isLegal: true, isWicket: false };
    const nextLegal = outcome.isLegal ? state.legalBalls + 1 : state.legalBalls;
    const over = outcome.isLegal
      ? Math.floor((nextLegal - 1) / 6)
      : Math.floor(state.legalBalls / 6);
    const ballInOver = outcome.isLegal
      ? ((nextLegal - 1) % 6) + 1
      : state.legalBalls % 6;

    const striker = state.striker.name;
    const nonStriker = state.nonStriker.name;
    const bowler = selectNextBowler(state, over);
    seq += 1;

    balls.push({
      seq,
      cycle: 1,
      innings,
      over,
      ball_in_over: ballInOver,
      batsman: striker,
      non_striker: nonStriker,
      bowler,
      batting_team: teams.battingTeam,
      runs: outcome.runs,
      extras: outcome.extras,
      is_legal: outcome.isLegal,
      is_wicket: outcome.isWicket,
      dismissed_batsman: outcome.isWicket ? striker : null,
      dismissal_text: outcome.isWicket ? `b ${bowler}` : null,
    });
  }

  return { teams, balls };
}

describe('Match config and innings engine (MUST rules)', () => {
  it('defines two fictional teams of 11 players with 5-6 bowlers and venue/format', () => {
    assert.equal(MATCH_CONFIG.id, 'demo');
    assert.equal(MATCH_CONFIG.format, 'T20');
    assert.ok(MATCH_CONFIG.venue);
    assert.ok(MATCH_CONFIG.toss);
    assert.equal(MATCH_CONFIG.teamA.players.length, 11);
    assert.equal(MATCH_CONFIG.teamB.players.length, 11);
    assert.ok(MATCH_CONFIG.teamA.bowlers.length >= 5 && MATCH_CONFIG.teamA.bowlers.length <= 6);
    assert.ok(MATCH_CONFIG.teamB.bowlers.length >= 5 && MATCH_CONFIG.teamB.bowlers.length <= 6);
    assert.equal(new Set([...MATCH_CONFIG.teamA.players, ...MATCH_CONFIG.teamB.players]).size, 22);
  });

  it('rotates strike on odd runs and at the end of an over', () => {
    const teams = getInningsTeams(1);
    const openA = teams.batters[0];
    const openB = teams.batters[1];

    // Ball 1: single -> strike swaps (openB on strike)
    const after1 = deriveInningsState([
      {
        seq: 1, cycle: 1, innings: 1, over: 0, ball_in_over: 1,
        batsman: openA, non_striker: openB, bowler: teams.bowlers[0],
        runs: 1, extras: 0, is_legal: true, is_wicket: false,
      },
    ], teams);
    assert.equal(after1.striker.name, openB);
    assert.equal(after1.nonStriker.name, openA);

    // Ball 2: 2 runs -> no swap (openB still on strike)
    const after2 = deriveInningsState([
      {
        seq: 1, cycle: 1, innings: 1, over: 0, ball_in_over: 1,
        batsman: openA, non_striker: openB, bowler: teams.bowlers[0],
        runs: 1, extras: 0, is_legal: true, is_wicket: false,
      },
      {
        seq: 2, cycle: 1, innings: 1, over: 0, ball_in_over: 2,
        batsman: openB, non_striker: openA, bowler: teams.bowlers[0],
        runs: 2, extras: 0, is_legal: true, is_wicket: false,
      },
    ], teams);
    assert.equal(after2.striker.name, openB);

    // Full over of dots -> strike swaps at end of over
    const sixDots = Array.from({ length: 6 }, (_, i) => ({
      seq: i + 1, cycle: 1, innings: 1, over: 0, ball_in_over: i + 1,
      batsman: openA, non_striker: openB, bowler: teams.bowlers[0],
      runs: 0, extras: 0, is_legal: true, is_wicket: false,
    }));
    const afterOver = deriveInningsState(sixDots, teams);
    assert.equal(afterOver.striker.name, openB);
    assert.equal(afterOver.nonStriker.name, openA);
  });

  it('brings in a new batter after a wicket and never lets a dismissed batter bat again', () => {
    const outcomes = Array.from({ length: 12 }, () => ({
      runs: 0, extras: 0, isLegal: true, isWicket: true,
    }));
    const { teams, balls } = simulateFullInnings({ innings: 1, outcomes });

    // 10-wicket limit stops innings at exactly 10 wickets.
    // On ball 6 (end of over 0), strike rotates so opener #2 (Rohan Kulkarni) faces ball 7
    // and gets out on 1.1, leaving Siddharth Pillai as the last batter not out.
    assert.equal(balls.length, 10);
    const dismissed = balls.map((b) => b.dismissed_batsman);
    assert.equal(new Set(dismissed).size, 10);
    assert.deepEqual(dismissed, [
      teams.batters[0],
      teams.batters[2],
      teams.batters[3],
      teams.batters[4],
      teams.batters[5],
      teams.batters[6],
      teams.batters[1],
      teams.batters[8],
      teams.batters[9],
      teams.batters[10],
    ]);

    // After ball 1 wicket, batter #3 enters
    const afterW1 = deriveInningsState(balls.slice(0, 1), teams);
    assert.equal(afterW1.striker.name, teams.batters[2]);
    assert.equal(afterW1.nonStriker.name, teams.batters[1]);
    assert.ok(afterW1.dismissedSet.has(teams.batters[0]));

    // After 10 wickets, innings is complete and none of the dismissed batters batted again
    const finalState = deriveInningsState(balls, teams);
    assert.equal(finalState.complete, true);
    assert.equal(finalState.wickets, 10);

    for (let i = 1; i < balls.length; i += 1) {
      const prevDismissed = new Set(balls.slice(0, i).map((b) => b.dismissed_batsman));
      assert.ok(!prevDismissed.has(balls[i].batsman));
      assert.ok(!prevDismissed.has(balls[i].non_striker));
    }
  });

  it('plays all 20 overs with max 4 overs per bowler and never consecutive overs', () => {
    const outcomes = [];
    for (let i = 0; i < 140; i += 1) {
      if (i === 5) outcomes.push({ runs: 0, extras: 1, isLegal: false, isWicket: false }); // wide
      else if (i === 18) outcomes.push({ runs: 1, extras: 1, isLegal: false, isWicket: false }); // nb+1
      else if (i % 17 === 0) outcomes.push({ runs: 4, extras: 0, isLegal: true, isWicket: false });
      else if (i % 29 === 0) outcomes.push({ runs: 6, extras: 0, isLegal: true, isWicket: false });
      else if (i === 25 || i === 70) outcomes.push({ runs: 0, extras: 0, isLegal: true, isWicket: true });
      else outcomes.push({ runs: i % 3, extras: 0, isLegal: true, isWicket: false });
    }

    const { teams, balls } = simulateFullInnings({ innings: 1, outcomes });
    const finalState = deriveInningsState(balls, teams);

    assert.equal(finalState.complete, true);
    assert.equal(finalState.legalBalls, MAX_LEGAL_BALLS);
    assert.equal(finalState.overs, '20.0');

    // Verify bowler per over rules
    const bowlerByOver = new Map();
    const legalByBowler = new Map();
    for (const b of balls) {
      if (bowlerByOver.has(b.over)) {
        assert.equal(bowlerByOver.get(b.over), b.bowler, `Over ${b.over} must use one bowler`);
      } else {
        bowlerByOver.set(b.over, b.bowler);
      }
      if (b.is_legal) {
        legalByBowler.set(b.bowler, (legalByBowler.get(b.bowler) || 0) + 1);
      }
    }

    assert.equal(bowlerByOver.size, 20);
    for (let ov = 1; ov < 20; ov += 1) {
      assert.notEqual(
        bowlerByOver.get(ov),
        bowlerByOver.get(ov - 1),
        `Same bowler cannot bowl consecutive overs ${ov - 1} and ${ov}`
      );
    }
    for (const [bowler, legal] of legalByBowler.entries()) {
      assert.ok(
        legal <= MAX_OVERS_PER_BOWLER * 6,
        `${bowler} exceeded 4 overs (${legal} legal balls)`
      );
    }

    // Restart rebuild produces identical state
    const midpoint = balls.slice(0, 47);
    const liveAtMid = deriveInningsState(midpoint, teams);
    const rebuiltAtMid = deriveInningsState(JSON.parse(JSON.stringify(midpoint)), teams);
    assert.deepEqual(rebuiltAtMid.striker, liveAtMid.striker);
    assert.deepEqual(rebuiltAtMid.nonStriker, liveAtMid.nonStriker);
    assert.deepEqual(rebuiltAtMid.bowler, liveAtMid.bowler);
    assert.deepEqual(rebuiltAtMid.partnership, liveAtMid.partnership);
    assert.equal(rebuiltAtMid.activeOverBowler, liveAtMid.activeOverBowler);
    assert.equal(rebuiltAtMid.lastCompletedOverBowler, liveAtMid.lastCompletedOverBowler);

    // Batter runs + extras === team total, and scorecard totals === scoreboard
    const board = computeScoreboard(balls);
    const card = computeScorecard(balls, {
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      battingTeam: teams.battingTeam,
      bowlingTeam: teams.bowlingTeam,
    });
    const sumBatterRuns = card.batting.reduce((acc, bat) => acc + bat.runs, 0);
    assert.equal(sumBatterRuns + card.extras.total, card.total.runs);
    assert.equal(card.total.runs, board.runs);
    assert.equal(card.total.wickets, board.wickets);
    assert.equal(card.total.overs, board.overs);
    assert.equal(card.total.runRate, board.runRate);
    assert.equal(card.fallOfWickets.length, new Set(card.fallOfWickets.map((f) => f.batsman)).size);
  });

  it('tracks innings 2 chase target, RRR, status line, and stops when target is reached', () => {
    const teams = getInningsTeams(2);
    const chaseMid = computeChaseInfo({
      innings: 2,
      runs: 120,
      wickets: 3,
      legalBalls: 102,
      target: 151,
      battingTeam: teams.battingTeam,
      bowlingTeam: teams.bowlingTeam,
    });
    assert.equal(chaseMid.target, 151);
    assert.equal(chaseMid.ballsRemaining, 18);
    assert.equal(chaseMid.runsNeeded, 31);
    assert.equal(chaseMid.requiredRunRate, 10.33);
    assert.equal(chaseMid.status, 'Jaipur Thunder need 31 from 18');

    // Innings 2 ends immediately when target is reached
    const balls = [
      { seq: 1, cycle: 1, innings: 2, over: 0, ball_in_over: 1, batsman: teams.batters[0], non_striker: teams.batters[1], bowler: teams.bowlers[0], runs: 6, extras: 0, is_legal: true, is_wicket: false },
      { seq: 2, cycle: 1, innings: 2, over: 0, ball_in_over: 2, batsman: teams.batters[0], non_striker: teams.batters[1], bowler: teams.bowlers[0], runs: 6, extras: 0, is_legal: true, is_wicket: false },
    ];
    const doneState = deriveInningsState(balls, teams, { target: 11 });
    assert.equal(doneState.complete, true);
    assert.equal(doneState.chaseStatus, 'Jaipur Thunder won by 10 wickets');

    // Tie and batting-first win statuses
    const tied = computeChaseInfo({
      innings: 2, runs: 150, wickets: 10, legalBalls: 100, target: 151,
      battingTeam: teams.battingTeam, bowlingTeam: teams.bowlingTeam,
    });
    assert.equal(tied.status, 'Match tied');

    const short = computeChaseInfo({
      innings: 2, runs: 138, wickets: 10, legalBalls: 110, target: 151,
      battingTeam: teams.battingTeam, bowlingTeam: teams.bowlingTeam,
    });
    assert.equal(short.status, 'Bhopal Blazers won by 12 runs');

    // Innings 1 has no chase info
    assert.equal(computeChaseInfo({ innings: 1, runs: 50, target: 100 }), null);
  });

  it('supports bowled, caught, lbw, and run out dismissals without crediting run out to bowler', () => {
    const teams = getInningsTeams(1);
    const bowler = teams.bowlers[0];
    const striker = teams.batters[0];
    const fielders = teams.fielders;

    const bowled = pickDismissal({ bowler, striker, fielders, roll: 0.1 });
    assert.equal(bowled.dismissalText, `b ${bowler}`);

    const caught = pickDismissal({ bowler, striker, fielders, roll: 0.5, fielderIdx: 0 });
    assert.equal(caught.dismissalText, `c ${fielders[0]} b ${bowler}`);

    const caughtAndBowled = pickDismissal({ bowler, striker, fielders: [bowler], roll: 0.5, fielderIdx: 0 });
    assert.equal(caughtAndBowled.dismissalText, `c & b ${bowler}`);

    const lbw = pickDismissal({ bowler, striker, fielders, roll: 0.8 });
    assert.equal(lbw.dismissalText, `lbw b ${bowler}`);

    const runOut = pickDismissal({ bowler, striker, fielders, roll: 0.95, fielderIdx: 1 });
    assert.equal(runOut.dismissalText, `run out (${fielders[1]})`);

    const balls = [
      {
        seq: 1, cycle: 1, innings: 1, over: 0, ball_in_over: 1,
        batsman: striker, non_striker: teams.batters[1], bowler,
        runs: 0, extras: 0, is_legal: true, is_wicket: true,
        dismissed_batsman: striker, dismissal_text: runOut.dismissalText,
      },
    ];
    const engine = deriveInningsState(balls, teams);
    assert.equal(engine.wickets, 1);
    assert.equal(engine.bowler.wickets, 0);

    const card = computeScorecard(balls, { matchId: 'demo', cycle: 1, innings: 1 });
    assert.equal(card.total.wickets, 1);
    assert.equal(card.bowling[0].wickets, 0);
    assert.equal(card.batting[0].dismissal, runOut.dismissalText);
  });

  it('computes lastResult from a finished previous cycle', () => {
    const prevCycle = [
      { innings: 1, batting_team: 'Bhopal Blazers', runs: 12, extras: 0, is_legal: true, is_wicket: false },
      ...Array.from({ length: 10 }, () => ({
        innings: 1, batting_team: 'Bhopal Blazers', runs: 0, extras: 0, is_legal: true, is_wicket: true,
      })),
      { innings: 2, batting_team: 'Jaipur Thunder', runs: 13, extras: 0, is_legal: true, is_wicket: false },
    ];
    assert.equal(computeLastMatchResult(prevCycle), 'Jaipur Thunder won by 10 wickets');

    // Incomplete second innings returns null
    const incomplete = prevCycle.slice(0, -1).concat([
      { innings: 2, batting_team: 'Jaipur Thunder', runs: 4, extras: 0, is_legal: true, is_wicket: false },
    ]);
    assert.equal(computeLastMatchResult(incomplete), null);
  });
});
