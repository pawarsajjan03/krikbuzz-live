import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { closePool, getPool, initSchema } from '../src/db/pool.js';

const JUDGE_ACCOUNTS = [
  {
    email: 'judge-fan@krikbuzz.test',
    password: process.env.JUDGE_FAN_PASSWORD || 'JudgeFan123!',
    name: 'Judge Fan',
    role: 'fan',
  },
  {
    email: 'judge-admin@krikbuzz.test',
    password: process.env.JUDGE_ADMIN_PASSWORD || 'JudgeAdmin123!',
    name: 'Judge Admin',
    role: 'admin',
  },
];

async function seedJudges() {
  await initSchema();
  const pool = getPool();

  for (const account of JUDGE_ACCOUNTS) {
    const hash = await bcrypt.hash(account.password, 10);
    const res = await pool.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING
       RETURNING email, role`,
      [account.email, hash, account.name, account.role]
    );

    if (res.rowCount > 0) {
      console.log(`Created judge account: ${account.email} (${account.role})`);
    } else {
      console.log(`Judge account already exists: ${account.email} (${account.role})`);
    }
  }
}

seedJudges()
  .catch((err) => {
    console.error('Failed to seed judge accounts:', err.message);
    process.exitCode = 1;
  })
  .finally(() => closePool());
