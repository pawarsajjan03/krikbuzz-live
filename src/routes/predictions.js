import { Router } from 'express';
import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { requireAuth } from '../middleware/auth.js';
import { getCurrentState } from '../services/matchState.js';
import {
  getLeaderboard,
  getNextPredictableOver,
  MAX_OVERS,
  VALID_BUCKETS,
} from '../services/predictions.js';
import { createTtlCache } from '../services/ttlCache.js';

const router = Router();
const leaderboardCache = createTtlCache(1000);

matchEvents.on('leaderboard', ({ matchId }) => {
  leaderboardCache.delete(`leaderboard:${matchId}`);
});

router.post('/:id/predictions', requireAuth, async (req, res) => {
  const matchId = req.params.id;
  const innings = Number(req.body?.innings);
  const over = Number(req.body?.over);
  const bucket = req.body?.bucket;

  if (!VALID_BUCKETS.includes(bucket)) {
    return res.status(400).json({
      error: 'Bucket must be one of "0-5", "6-10", or "11+"',
    });
  }

  if (!Number.isInteger(innings) || (innings !== 1 && innings !== 2)) {
    return res.status(400).json({ error: 'Innings must be 1 or 2' });
  }

  if (!Number.isInteger(over) || over < 0) {
    return res.status(400).json({ error: 'Over must be a non-negative integer' });
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');

    const matchRes = await client.query(
      `SELECT id, current_cycle
       FROM matches
       WHERE id = $1
       FOR UPDATE`,
      [matchId]
    );

    if (matchRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Match not found' });
    }

    const state = await getCurrentState(matchId, client);
    const nextTarget = getNextPredictableOver(state.cycle, state.balls);

    if (over >= MAX_OVERS || nextTarget.available === false) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'No more overs in this innings',
      });
    }

    if (innings !== nextTarget.innings || over !== nextTarget.over) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Over is locked. Only Over ${nextTarget.over + 1} (balls ${nextTarget.over}.1 to ${nextTarget.over}.6) of innings ${nextTarget.innings} can be predicted`,
      });
    }

    const insertRes = await client.query(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, innings, over, bucket`,
      [req.user.id, matchId, nextTarget.cycle, innings, over, bucket]
    );

    await client.query('COMMIT');
    return res.status(201).json({ prediction: insertRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'You have already submitted a prediction for this over',
      });
    }
    return res.status(500).json({ error: 'Failed to save prediction' });
  } finally {
    client.release();
  }
});

router.get('/:id/predictions/next', requireAuth, async (req, res) => {
  const matchId = req.params.id;

  try {
    const state = await getCurrentState(matchId);
    if (!state) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const nextTarget = getNextPredictableOver(state.cycle, state.balls);
    if (nextTarget.available === false) {
      return res.status(200).json({
        available: false,
        reason: nextTarget.reason || 'innings_ending',
      });
    }

    const existingRes = await getPool().query(
      `SELECT id, bucket, innings, over, cycle
       FROM predictions
       WHERE user_id = $1 AND match_id = $2 AND cycle = $3 AND innings = $4 AND over = $5`,
      [req.user.id, matchId, nextTarget.cycle, nextTarget.innings, nextTarget.over]
    );

    return res.status(200).json({
      innings: nextTarget.innings,
      over: nextTarget.over,
      cycle: nextTarget.cycle,
      locked: false,
      prediction: existingRes.rows[0] || null,
    });
  } catch {
    return res.status(500).json({ error: 'Failed to determine next over' });
  }
});

router.get('/:id/predictions/mine', requireAuth, async (req, res) => {
  const matchId = req.params.id;

  try {
    const matchRes = await getPool().query(
      'SELECT id FROM matches WHERE id = $1',
      [matchId]
    );
    if (matchRes.rowCount === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const predsRes = await getPool().query(
      `SELECT id, cycle, innings, over, bucket, points_awarded, created_at
       FROM predictions
       WHERE user_id = $1 AND match_id = $2
       ORDER BY created_at DESC
       LIMIT 20`,
      [req.user.id, matchId]
    );

    return res.status(200).json({
      predictions: predsRes.rows.map((r) => ({
        id: r.id,
        cycle: r.cycle,
        innings: r.innings,
        over: r.over,
        bucket: r.bucket,
        points_awarded: r.points_awarded,
        createdAt: r.created_at,
      })),
    });
  } catch {
    return res.status(500).json({ error: 'Failed to load predictions' });
  }
});

router.get('/:id/leaderboard', async (req, res) => {
  const matchId = req.params.id;
  const cacheKey = `leaderboard:${matchId}`;
  const cached = leaderboardCache.get(cacheKey);
  if (cached) {
    return res.status(200).json(cached);
  }

  try {
    const matchRes = await getPool().query(
      'SELECT id FROM matches WHERE id = $1',
      [matchId]
    );
    if (matchRes.rowCount === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const leaderboard = await getLeaderboard(matchId);
    const payload = { leaderboard };
    leaderboardCache.set(cacheKey, payload);
    return res.status(200).json(payload);
  } catch {
    return res.status(500).json({ error: 'Failed to load leaderboard' });
  }
});

export default router;
