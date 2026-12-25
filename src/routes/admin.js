import { Router } from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { getLlmStatus } from '../services/llmBudget.js';

const router = Router();

router.get('/llm-status', requireAuth, requireAdmin, (_req, res) => {
  return res.status(200).json(getLlmStatus());
});

export default router;
