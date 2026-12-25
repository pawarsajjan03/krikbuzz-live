import { Router } from 'express';
import { getPool } from '../db/pool.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { getCurrentState } from '../services/matchState.js';
import { formatBall, generateNextBall } from '../services/simulator.js';
import { getLatestSummaries } from '../services/summary.js';

const router = Router();

router.get('/', async (_req, res) => {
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
          title: state.match.title,
          status: state.match.status,
          currentCycle: state.cycle,
          currentInnings: state.innings,
          currentOver: state.over,
          score: state.score,
        };
      })
    );

    return res.status(200).json({ matches });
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
