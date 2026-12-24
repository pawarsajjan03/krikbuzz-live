import { Router } from 'express';
import { getPool } from '../db/pool.js';
import { requireAuth } from '../middleware/auth.js';
import {
  getLeaderboard,
  getNextPredictableOver,
  VALID_BUCKETS,
} from '../services/predictions.js';

const router = Router();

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

  if (!Number.isInteger(over) || over < 0 || over >= 20) {
    return res.status(400).json({ error: 'Over must be an integer between 0 and 19' });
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

    const currentCycle = matchRes.rows[0].current_cycle ?? 1;

    const ballsRes = await client.query(
      `SELECT seq, cycle, innings, over, ball_in_over, runs, extras, is_legal, is_wicket
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, currentCycle]
    );

    const nextTarget = getNextPredictableOver(currentCycle, ballsRes.rows);

    if (innings !== nextTarget.innings || over !== nextTarget.over) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Over is locked. Only the next unstarted over (innings ${nextTarget.innings}, over ${nextTarget.over}) can be predicted`,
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
    const matchRes = await getPool().query(
      `SELECT id, current_cycle
       FROM matches
       WHERE id = $1`,
      [matchId]
    );
    if (matchRes.rowCount === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const currentCycle = matchRes.rows[0].current_cycle ?? 1;
    const ballsRes = await getPool().query(
      `SELECT seq, cycle, innings, over, ball_in_over, runs, extras, is_legal, is_wicket
       FROM balls
       WHERE match_id = $1 AND cycle = $2
       ORDER BY seq ASC`,
      [matchId, currentCycle]
    );

    const nextTarget = getNextPredictableOver(currentCycle, ballsRes.rows);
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

  try {
    const matchRes = await getPool().query(
      'SELECT id FROM matches WHERE id = $1',
      [matchId]
    );
    if (matchRes.rowCount === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const leaderboard = await getLeaderboard(matchId);
    return res.status(200).json({ leaderboard });
  } catch {
    return res.status(500).json({ error: 'Failed to load leaderboard' });
  }
});

export default router;
