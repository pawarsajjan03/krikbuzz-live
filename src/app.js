import express from 'express';
import { createAskRouter } from './routes/ask.js';
import authRoutes from './routes/auth.js';
import { createChatRouter } from './routes/chat.js';
import matchRoutes from './routes/matches.js';
import predictionRoutes from './routes/predictions.js';

/**
 * Create and configure the Express application.
 */
export function createApp(options = {}) {
  const app = express();
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/matches', matchRoutes);
  app.use('/api/matches', predictionRoutes);
  app.use('/api/matches', createChatRouter(options));
  app.use('/api/matches', createAskRouter(options));

  return app;
}
