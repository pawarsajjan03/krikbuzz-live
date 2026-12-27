import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, getPool, initSchema } from '../src/db/pool.js';

const JUDGE_EMAILS = ['judge-fan@krikbuzz.test', 'judge-admin@krikbuzz.test'];

/**
 * Clean pre-submission test rows for match "demo" (chat_messages, predictions,
 * and innings_summaries created before cutoff) plus throwaway @test.invalid users.
 * NEVER deletes ADMIN_EMAIL, judge accounts, balls, matches, or last_seq.
 *
 * Defaults to DRY RUN (apply = false).
 */
export async function preSubmitClean({
  matchId = 'demo',
  apply = false,
  pool = getPool(),
  logger = console.log,
  cutoff = new Date().toISOString(),
  adminEmail = process.env.ADMIN_EMAIL || '',
} = {}) {
  const normalizedAdmin = adminEmail.trim().toLowerCase();
  const protectedEmails = [
    ...JUDGE_EMAILS.map((e) => e.toLowerCase()),
    ...(normalizedAdmin ? [normalizedAdmin] : []),
  ];

  const client = await pool.connect();
  try {
    if (apply) await client.query('BEGIN');

    const chatRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM chat_messages
       WHERE match_id = $1 AND created_at < $2`,
      [matchId, cutoff]
    );
    const predRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM predictions
       WHERE match_id = $1 AND created_at < $2`,
      [matchId, cutoff]
    );
    const sumRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM innings_summaries
       WHERE match_id = $1 AND created_at < $2`,
      [matchId, cutoff]
    );
    const usersRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM users
       WHERE LOWER(email) LIKE '%@test.invalid'
         AND NOT (LOWER(email) = ANY($1::text[]))`,
      [protectedEmails]
    );

    const counts = {
      chatMessages: chatRes.rows[0].cnt,
      predictions: predRes.rows[0].cnt,
      summaries: sumRes.rows[0].cnt,
      testUsers: usersRes.rows[0].cnt,
    };

    if (!apply) {
      logger(`DRY RUN pre-submit cleanup for match "${matchId}" (nothing deleted, cutoff=${cutoff}):`);
      logger(`  chat_messages (< cutoff): ${counts.chatMessages}`);
      logger(`  predictions (< cutoff): ${counts.predictions}`);
      logger(`  innings_summaries (< cutoff): ${counts.summaries}`);
      logger(`  users (*@test.invalid, excluding ADMIN_EMAIL & judges): ${counts.testUsers}`);
      logger('  balls / matches / last_seq / ADMIN_EMAIL / judge accounts: untouched');
      logger('Run with --yes to actually delete these rows.');
      return { applied: false, matchId, cutoff, counts };
    }

    const dc = await client.query(
      `DELETE FROM chat_messages
       WHERE match_id = $1 AND created_at < $2`,
      [matchId, cutoff]
    );
    const dp = await client.query(
      `DELETE FROM predictions
       WHERE match_id = $1 AND created_at < $2`,
      [matchId, cutoff]
    );
    const ds = await client.query(
      `DELETE FROM innings_summaries
       WHERE match_id = $1 AND created_at < $2`,
      [matchId, cutoff]
    );
    const du = await client.query(
      `DELETE FROM users
       WHERE LOWER(email) LIKE '%@test.invalid'
         AND NOT (LOWER(email) = ANY($1::text[]))`,
      [protectedEmails]
    );

    await client.query('COMMIT');

    const deleted = {
      chatMessages: dc.rowCount,
      predictions: dp.rowCount,
      summaries: ds.rowCount,
      testUsers: du.rowCount,
    };

    logger(`Pre-submit cleanup complete for match "${matchId}" (cutoff=${cutoff}):`);
    logger(`  chat_messages deleted: ${deleted.chatMessages}`);
    logger(`  predictions deleted: ${deleted.predictions}`);
    logger(`  innings_summaries deleted: ${deleted.summaries}`);
    logger(`  users (*@test.invalid) deleted: ${deleted.testUsers}`);
    logger('  balls / matches / last_seq / ADMIN_EMAIL / judge accounts: untouched');

    return { applied: true, matchId, cutoff, counts: deleted };
  } catch (err) {
    if (apply) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const apply = process.argv.includes('--yes');
  initSchema()
    .then(() => preSubmitClean({ matchId: 'demo', apply }))
    .catch((err) => {
      console.error('pre-submit-clean failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
