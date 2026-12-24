import { Router } from 'express';
import { getPool } from '../db/pool.js';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { computeScoreboard } from '../services/scoreboard.js';
import { formatBall, generateNextBall } from '../services/simulator.js';

const router = Router();

router.get('/', async (_req, res) => {
  try {
    const matchesRes = await getPool().query(
      `SELECT id, title, status, current_innings, current_over
       FROM matches
       ORDER BY created_at ASC`
    );

    const matches = await Promise.all(
      matchesRes.rows.map(async (match) => {
        const ballsRes = await getPool().query(
          `SELECT seq, innings, over, ball_in_over, runs, extras, is_legal, is_wicket
           FROM balls
           WHERE match_id = $1
           ORDER BY seq ASC`,
          [match.id]
        );

        return {
          id: match.id,
          title: match.title,
          status: match.status,
          currentInnings: match.current_innings,
          currentOver: match.current_over,
          score: computeScoreboard(ballsRes.rows),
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
