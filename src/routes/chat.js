import { Router } from 'express';
import { getPool } from '../db/pool.js';
import { matchEvents } from '../events/matchEvents.js';
import { requireAuth } from '../middleware/auth.js';
import { moderateChatMessage } from '../services/moderation.js';
import { createChatRateLimiter } from '../services/rateLimit.js';

const MAX_TEXT_LENGTH = 300;

/**
 * Create the chat router for posting and reading match chat messages.
 */
export function createChatRouter({
  moderate = moderateChatMessage,
  rateLimiter = createChatRateLimiter(),
} = {}) {
  const router = Router();

  router.post('/:id/chat', requireAuth, async (req, res) => {
    const matchId = req.params.id;
    const rawText = req.body?.text;

    if (typeof rawText !== 'string') {
      return res.status(400).json({ error: 'Message text is required' });
    }

    const text = rawText.trim();
    if (!text || text.length > MAX_TEXT_LENGTH) {
      return res.status(400).json({
        error: `Message must be between 1 and ${MAX_TEXT_LENGTH} characters`,
      });
    }

    try {
      const matchRes = await getPool().query(
        'SELECT id FROM matches WHERE id = $1',
        [matchId]
      );
      if (matchRes.rowCount === 0) {
        return res.status(404).json({ error: 'Match not found' });
      }

      // Check rate limit BEFORE moderation so abusers do not trigger LLM calls
      const limit = rateLimiter.check(req.user.id, matchId);
      if (!limit.allowed) {
        res.set('Retry-After', String(limit.retryAfter));
        return res.status(429).json({
          error: 'Rate limit exceeded. Try again shortly.',
        });
      }

      const mod = await moderate(text);
      if (!mod.allowed) {
        return res.status(422).json({
          error: 'message blocked',
          reason: mod.reason || 'Blocked by moderation',
        });
      }

      const insertRes = await getPool().query(
        `INSERT INTO chat_messages (match_id, user_id, text)
         VALUES ($1, $2, $3)
         RETURNING id, created_at`,
        [matchId, req.user.id, text]
      );

      const saved = insertRes.rows[0];
      const message = {
        id: saved.id,
        userId: req.user.id,
        name: req.user.name,
        text,
        createdAt: saved.created_at,
      };

      matchEvents.emit('chat', {
        id: saved.id,
        matchId,
        name: req.user.name,
        text,
        createdAt: saved.created_at,
      });

      return res.status(201).json({ message });
    } catch {
      return res.status(500).json({ error: 'Failed to send chat message' });
    }
  });

  router.get('/:id/chat', async (req, res) => {
    const matchId = req.params.id;
    const rawLimit = req.query.limit;
    let limit = 50;

    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return res.status(400).json({ error: 'Invalid limit parameter' });
      }
      limit = Math.min(parsed, 100);
    }

    try {
      const matchRes = await getPool().query(
        'SELECT id FROM matches WHERE id = $1',
        [matchId]
      );
      if (matchRes.rowCount === 0) {
        return res.status(404).json({ error: 'Match not found' });
      }

      const rowsRes = await getPool().query(
        `SELECT c.id, u.name, c.text, c.created_at
         FROM chat_messages c
         JOIN users u ON u.id = c.user_id
         WHERE c.match_id = $1
         ORDER BY c.created_at DESC
         LIMIT $2`,
        [matchId, limit]
      );

      const messages = rowsRes.rows
        .reverse()
        .map((row) => ({
          id: row.id,
          name: row.name,
          text: row.text,
          createdAt: row.created_at,
        }));

      return res.status(200).json({ messages });
    } catch {
      return res.status(500).json({ error: 'Failed to load chat messages' });
    }
  });

  return router;
}
