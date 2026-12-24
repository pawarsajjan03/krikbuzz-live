import { Router } from 'express';
import { optionalAuth } from '../middleware/auth.js';
import { answerMatchQuestion } from '../services/ask.js';
import { createChatRateLimiter } from '../services/rateLimit.js';

const MAX_QUESTION_LENGTH = 300;

/**
 * Create the "Ask the match" router.
 */
export function createAskRouter({
  ask = answerMatchQuestion,
  askRateLimiter = createChatRateLimiter(),
} = {}) {
  const router = Router();

  router.post('/:id/ask', optionalAuth, async (req, res) => {
    const matchId = req.params.id;
    const rawQuestion = req.body?.question;

    if (typeof rawQuestion !== 'string') {
      return res.status(400).json({ error: 'Question is required' });
    }

    const question = rawQuestion.trim();
    if (!question || question.length > MAX_QUESTION_LENGTH) {
      return res.status(400).json({
        error: `Question must be between 1 and ${MAX_QUESTION_LENGTH} characters`,
      });
    }

    const rateKey = req.user?.id || req.ip || 'anonymous';
    const limit = askRateLimiter.check(`ask:${rateKey}`, matchId);
    if (!limit.allowed) {
      res.set('Retry-After', String(limit.retryAfter));
      return res.status(429).json({
        error: 'Too many questions. Try again shortly.',
      });
    }

    try {
      const answer = await ask(matchId, question);
      if (answer === null) {
        return res.status(404).json({ error: 'Match not found' });
      }
      return res.status(200).json({ answer });
    } catch {
      return res.status(500).json({ error: 'Failed to answer question' });
    }
  });

  return router;
}
