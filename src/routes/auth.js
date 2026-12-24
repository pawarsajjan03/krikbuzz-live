import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { getPool } from '../db/pool.js';
import { signToken } from '../middleware/auth.js';

const router = Router();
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

router.post('/signup', async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = req.body?.password;
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';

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
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const matches = await bcrypt.compare(password, row.password_hash);
    if (!matches) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = { id: row.id, email: row.email, name: row.name, role: row.role };
    const token = signToken(user);
    return res.status(200).json({ token, user });
  } catch {
    return res.status(500).json({ error: 'Failed to log in' });
  }
});

export default router;
