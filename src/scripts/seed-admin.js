import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { closePool, getPool, initSchema } from '../db/pool.js';

async function seedAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;

  if (!email || !password || password.length < 6) {
    throw new Error(
      'Set valid ADMIN_EMAIL and ADMIN_PASSWORD (min 6 chars) in .env'
    );
  }

  await initSchema();
  const passwordHash = await bcrypt.hash(password, 10);

  const result = await getPool().query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, 'Admin', 'admin')
     ON CONFLICT (email)
     DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'
     RETURNING id, email, name, role`,
    [email, passwordHash]
  );

  const admin = result.rows[0];
  console.log(`Admin user ready: ${admin.email} (role: ${admin.role})`);
}

seedAdmin()
  .catch((err) => {
    console.error('Failed to seed admin:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closePool());
