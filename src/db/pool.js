import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(__dirname, 'schema.sql');

let pool;

/**
 * Return the shared PostgreSQL connection pool configured for Neon SSL.
 */
export function getPool() {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL is not set');
    }

    const useSsl =
      connectionString.includes('sslmode=') ||
      connectionString.includes('neon.tech');

    const normalizedUrl = connectionString.replace(
      /sslmode=(prefer|require|verify-ca)\b/i,
      'sslmode=verify-full'
    );

    pool = new Pool({
      connectionString: normalizedUrl,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
    });
  }
  return pool;
}

/**
 * Execute the SQL schema file to ensure all tables and indexes exist.
 */
export async function initSchema() {
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(918273)');
    await client.query(sql);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Close the database pool cleanly (used by scripts and tests).
 */
export async function closePool() {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}
