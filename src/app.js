import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { gzipMiddleware } from './middleware/gzip.js';
import adminRoutes from './routes/admin.js';
import { createAskRouter } from './routes/ask.js';
import { createAuthRouter } from './routes/auth.js';
import { createChatRouter } from './routes/chat.js';
import matchRoutes from './routes/matches.js';
import predictionRoutes from './routes/predictions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../public');
const APP_VERSION = process.env.RENDER_GIT_COMMIT || process.env.APP_VERSION || String(Date.now());

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

/**
 * Create and configure the Express application.
 */
export function createApp(options = {}) {
  const app = express();
  app.set('trust proxy', 1);

  // Security headers (no external library needed)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', CSP_HEADER);
    next();
  });

  // Gzip for JSON & static files (WebSocket upgrades bypass Express)
  app.use(gzipMiddleware);

  // Enforce 10kb JSON body limit
  app.use(express.json({ limit: '10kb' }));

  // Handle malformed or oversized JSON bodies cleanly
  app.use((err, _req, res, next) => {
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ error: 'Request body too large (max 10kb)' });
    }
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/version.json', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ version: APP_VERSION });
  });

  app.use('/api/auth', createAuthRouter(options));
  app.use('/api/admin', adminRoutes);
  app.use('/api/matches', matchRoutes);
  app.use('/api/matches', predictionRoutes);
  app.use('/api/matches', createChatRouter(options));
  app.use('/api/matches', createAskRouter(options));

  app.use(express.static(publicDir));

  return app;
}
