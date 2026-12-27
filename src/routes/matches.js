import { Router } from 'express';
import { getInningsTeams } from '../config/matchConfig.js';
import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { computeAnalysis } from '../services/analysis.js';
import { isLegacyBall } from '../services/inningsEngine.js';
import { getCurrentState } from '../services/matchState.js';
import { computeScorecard } from '../services/scoreboard.js';
import { formatBall, generateNextBall } from '../services/simulator.js';
import { getLatestSummaries } from '../services/summary.js';
import { createTtlCache } from '../services/ttlCache.js';

const router = Router();
const matchesCache = createTtlCache(1000);
const scorecardCache = createTtlCache(1000);
const analysisCache = createTtlCache(1000);

matchEvents.on('ball', (ball) => {
  matchesCache.delete('matches');
  scorecardCache.delete(`${ball.matchId}:${ball.cycle ?? 1}:${ball.innings}`);
  scorecardCache.delete(`${ball.matchId}:default`);
  analysisCache.delete(`${ball.matchId}:${ball.cycle ?? 1}:1`);
  analysisCache.delete(`${ball.matchId}:${ball.cycle ?? 1}:2`);
});

router.get('/', async (_req, res) => {
  const cached = matchesCache.get('matches');
  if (cached) {
    return res.status(200).json(cached);
  }

  try {
    const matchesRes = await getPool().query(
      `SELECT id
       FROM matches
       ORDER BY created_at ASC`
    );

    const matches = await Promise.all(
      matchesRes.rows.map(async (row) => {
        const state = await getCurrentState(row.id);
        return {
          id: state.match.id,
          title: state.title,
          venue: state.venue,
          format: state.format,
          toss: state.toss,
          status: state.match.status,
          currentCycle: state.cycle,
          currentInnings: state.innings,
          currentOver: state.over,
          battingTeam: state.battingTeam,
          bowlingTeam: state.bowlingTeam,
          striker: state.striker,
          nonStriker: state.nonStriker,
          bowler: state.bowler,
          partnership: state.partnership,
          target: state.target,
          requiredRunRate: state.requiredRunRate,
          ballsRemaining: state.ballsRemaining,
          chaseStatus: state.chaseStatus,
          lastResult: state.lastResult,
          teamColors: state.teamColors,
          score: state.score,
        };
      })
    );

    const payload = { matches };
    matchesCache.set('matches', payload);
    return res.status(200).json(payload);
  } catch {
    return res.status(500).json({ error: 'Failed to load matches' });
  }
});

router.get('/:id/balls', async (req, res) => {
  const matchId = req.params.id;
  const rawSince = req.query.since;
  const since = rawSince === undefined ? 0 : Number(rawSince);

  if (!Number.isInteger(since) || since < 0) {
    return res.status(400).json({ error: 'Invalid since parameter' });
  }

  const rawLast = req.query.last;
  let last = null;
  if (rawLast !== undefined) {
    const parsedLast = Number(rawLast);
    if (!Number.isInteger(parsedLast) || parsedLast < 1) {
      return res.status(400).json({ error: 'Invalid last parameter' });
    }
    last = Math.min(parsedLast, 200);
  }

  try {
    const matchRes = await getPool().query(
      'SELECT id FROM matches WHERE id = $1',
      [matchId]
    );
    if (matchRes.rowCount === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const ballsRes =
      last !== null
        ? await getPool().query(
            `SELECT * FROM (
               SELECT *
               FROM balls
               WHERE match_id = $1 AND seq > $2
               ORDER BY seq DESC
               LIMIT $3
             ) recent
             ORDER BY seq ASC`,
            [matchId, since, last]
          )
        : await getPool().query(
            `SELECT *
             FROM balls
             WHERE match_id = $1 AND seq > $2
             ORDER BY seq ASC`,
            [matchId, since]
          );

    return res.status(200).json({
      balls: ballsRes.rows.map(formatBall),
    });
  } catch {
    return res.status(500).json({ error: 'Failed to load balls' });
  }
});

router.get('/:id/scorecard', async (req, res) => {
  const matchId = req.params.id;
  const rawInnings = req.query.innings;
  const rawCycle = req.query.cycle;

  let requestedInnings = null;
  if (rawInnings !== undefined) {
    const parsed = Number(rawInnings);
    if (!Number.isInteger(parsed) || (parsed !== 1 && parsed !== 2)) {
      return res.status(400).json({ error: 'Innings must be 1 or 2' });
    }
    requestedInnings = parsed;
  }

  let requestedCycle = null;
  if (rawCycle !== undefined) {
    const parsed = Number(rawCycle);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return res.status(400).json({ error: 'Cycle must be a positive integer' });
    }
    requestedCycle = parsed;
  }

  try {
    const state = await getCurrentState(matchId);
    if (!state) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const cycle = requestedCycle ?? state.cycle;
    const innings = requestedInnings ?? state.innings;
    const cacheKey = `${matchId}:${cycle}:${innings}`;
    const cached = scorecardCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const ballsRes = await getPool().query(
      `SELECT seq, cycle, innings, over, ball_in_over, batsman, non_striker, bowler,
              batting_team, runs, extras, is_legal, is_wicket, dismissed_batsman, dismissal_text
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3
       ORDER BY seq ASC`,
      [matchId, cycle, innings]
    );

    let target = null;
    if (innings === 2) {
      const inn1Res = await getPool().query(
        `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(runs + extras), 0)::int AS total_runs
         FROM balls
         WHERE match_id = $1 AND cycle = $2 AND innings = 1`,
        [matchId, cycle]
      );
      if (inn1Res.rows[0].cnt > 0) {
        target = inn1Res.rows[0].total_runs + 1;
      }
    }

    const teams = getInningsTeams(innings);
    const payload = computeScorecard(ballsRes.rows, {
      matchId,
      cycle,
      innings,
      battingTeam: ballsRes.rows[0]?.batting_team || teams.battingTeam,
      bowlingTeam: teams.bowlingTeam,
      battingOrder: teams.batters,
      target,
    });
    scorecardCache.set(cacheKey, payload);
    return res.status(200).json(payload);
  } catch {
    return res.status(500).json({ error: 'Failed to load scorecard' });
  }
});

router.get('/:id/analysis', async (req, res) => {
  const matchId = req.params.id;
  const rawInnings = req.query.innings;
  const rawCycle = req.query.cycle;

  let requestedInnings = null;
  if (rawInnings !== undefined) {
    const parsed = Number(rawInnings);
    if (!Number.isInteger(parsed) || (parsed !== 1 && parsed !== 2)) {
      return res.status(400).json({ error: 'Innings must be 1 or 2' });
    }
    requestedInnings = parsed;
  }

  let requestedCycle = null;
  if (rawCycle !== undefined) {
    const parsed = Number(rawCycle);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return res.status(400).json({ error: 'Cycle must be a positive integer' });
    }
    requestedCycle = parsed;
  }

  try {
    const state = await getCurrentState(matchId);
    if (!state) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const cycle = requestedCycle ?? state.cycle;
    const innings = requestedInnings ?? state.innings;
    const cacheKey = `${matchId}:${cycle}:${innings}`;
    const cached = analysisCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const cycleBallsRes = await getPool().query(
      `SELECT seq, cycle, innings, over, ball_in_over, batsman, non_striker, bowler,
              batting_team, runs, extras, is_legal, is_wicket, dismissed_batsman, dismissal_text
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, cycle]
    );

    const inn1Balls = cycleBallsRes.rows.filter((b) => b.innings === 1);
    const inn2Balls = cycleBallsRes.rows.filter((b) => b.innings === 2);
    const selectedBalls = innings === 2 ? inn2Balls : inn1Balls;
    const otherBalls = innings === 2 ? inn1Balls : inn2Balls;

    let target = null;
    const modernInn1 = inn1Balls.filter((b) => !isLegacyBall(b));
    if (innings === 2 && modernInn1.length > 0) {
      target =
        modernInn1.reduce(
          (sum, b) => sum + Number(b.runs || 0) + Number(b.extras || 0),
          0
        ) + 1;
    }

    const selectedTeams = getInningsTeams(innings);
    const otherTeams = getInningsTeams(innings === 2 ? 1 : 2);
    const payload = computeAnalysis(selectedBalls, otherBalls, {
      matchId,
      cycle,
      innings,
      battingTeam: selectedBalls.find((b) => b.batting_team)?.batting_team || selectedTeams.battingTeam,
      otherTeam: otherBalls.find((b) => b.batting_team)?.batting_team || otherTeams.battingTeam,
      target,
    });

    analysisCache.set(cacheKey, payload);
    return res.status(200).json(payload);
  } catch {
    return res.status(500).json({ error: 'Failed to load analysis' });
  }
});

router.get('/:id/summaries', async (req, res) => {
  const matchId = req.params.id;
  const rawLimit = req.query.limit;
  let limit = 3;

  if (rawLimit !== undefined) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return res.status(400).json({ error: 'Invalid limit parameter' });
    }
    limit = Math.min(parsed, 20);
  }

  try {
    const matchRes = await getPool().query(
      'SELECT id FROM matches WHERE id = $1',
      [matchId]
    );
    if (matchRes.rowCount === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const summaries = await getLatestSummaries(matchId, limit);
    return res.status(200).json({ summaries });
  } catch {
    return res.status(500).json({ error: 'Failed to load innings summaries' });
  }
});

router.post('/:id/simulate', requireAuth, requireAdmin, async (req, res) => {
  const matchId = req.params.id;

  try {
    const ball = await generateNextBall(matchId);
    if (!ball) {
      return res.status(404).json({ error: 'Match not found' });
    }

    return res.status(200).json({ status: 'ok', ball });
  } catch {
    return res.status(500).json({ error: 'Failed to simulate ball' });
  }
});

export default router;
