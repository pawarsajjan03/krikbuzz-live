import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { getPool } from '../db/pool.js';
import { signToken } from '../middleware/auth.js';
import { createAuthRateLimiter } from '../services/rateLimit.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function validateCredentials(email, password) {
  if (!EMAIL_REGEX.test(email)) {
    return 'Please provide a valid email address';
  }
  if (typeof password !== 'string' || password.length < 6) {
    return 'Password must be at least 6 characters';
  }
  return null;
}

function checkRateLimits(limiter, keys) {
  for (const key of keys) {
    const check = limiter.peek(key);
    if (!check.allowed) return check;
  }
  return { allowed: true, retryAfter: 0 };
}

function hitRateLimits(limiter, keys) {
  for (const key of keys) {
    limiter.hit(key);
  }
}

/**
 * Create the auth router with per-IP and per-email rate limits (10 / 15 min).
 * Login counts failures only; signup counts every attempt.
 */
export function createAuthRouter({
  authLimiter = createAuthRateLimiter(),
} = {}) {
  const router = Router();

  router.post('/signup', async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const ip = req.ip || 'unknown';

    const keys = [`signup:ip:${ip}`];
    if (email) keys.push(`signup:email:${email}`);

    const limited = checkRateLimits(authLimiter, keys);
    if (!limited.allowed) {
      res.set('Retry-After', String(limited.retryAfter));
      return res.status(429).json({
        error: 'Too many signup attempts. Please try again later.',
      });
    }
    hitRateLimits(authLimiter, keys);

    const validationError = validateCredentials(email, password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    try {
      const passwordHash = await bcrypt.hash(password, 10);
      const result = await getPool().query(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, 'fan')
         RETURNING id, email, name, role`,
        [email, passwordHash, name]
      );

      const user = result.rows[0];
      const token = signToken(user);
      return res.status(201).json({ token, user });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'Email is already registered' });
      }
      return res.status(500).json({ error: 'Failed to create account' });
    }
  });

  router.post('/login', async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    const ip = req.ip || 'unknown';

    const keys = [`login:ip:${ip}`];
    if (email) keys.push(`login:email:${email}`);

    const limited = checkRateLimits(authLimiter, keys);
    if (!limited.allowed) {
      res.set('Retry-After', String(limited.retryAfter));
      return res.status(429).json({
        error: 'Too many failed login attempts. Please try again later.',
      });
    }

    const validationError = validateCredentials(email, password);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    try {
      const result = await getPool().query(
        `SELECT id, email, name, role, password_hash
         FROM users
         WHERE email = $1`,
        [email]
      );

      const row = result.rows[0];
      if (!row) {
        hitRateLimits(authLimiter, keys);
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const matches = await bcrypt.compare(password, row.password_hash);
      if (!matches) {
        hitRateLimits(authLimiter, keys);
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const user = { id: row.id, email: row.email, name: row.name, role: row.role };
      const token = signToken(user);
      return res.status(200).json({ token, user });
    } catch {
      return res.status(500).json({ error: 'Failed to log in' });
    }
  });

  return router;
}

export default createAuthRouter();
