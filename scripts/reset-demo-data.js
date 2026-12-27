import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_PLAYER_NAMES, CONFIGURED_TEAMS } from '../src/config/matchConfig.js';
import { closePool, getPool, initSchema } from '../src/db/pool.js';

/**
 * Clean legacy demo data (balls with batting_team NULL or not in CONFIGURED_TEAMS,
 * or batsman/bowler/non_striker not in current squads, summaries/predictions of those
 * cycles, and chat messages older than the first non-legacy ball) for a single match
 * without lowering last_seq or touching users, ADMIN_EMAIL, or judge accounts.
 *
 * Defaults to DRY RUN (apply = false).
 */
export async function resetDemoData({
  matchId = 'demo',
  apply = false,
  pool = getPool(),
  logger = console.log,
  configuredTeams = CONFIGURED_TEAMS,
  configuredPlayers = ALL_PLAYER_NAMES,
} = {}) {
  const legacyWhere = `(
    batting_team IS NULL
    OR NOT (batting_team = ANY($2::text[]))
    OR batsman IS NULL
    OR NOT (batsman = ANY($3::text[]))
    OR bowler IS NULL
    OR NOT (bowler = ANY($3::text[]))
    OR (non_striker IS NOT NULL AND non_striker <> '' AND NOT (non_striker = ANY($3::text[])))
  )`;
  const nonLegacyWhere = `(
    batting_team = ANY($2::text[])
    AND batsman = ANY($3::text[])
    AND bowler = ANY($3::text[])
    AND (non_striker IS NULL OR non_striker = '' OR non_striker = ANY($3::text[]))
  )`;
  const client = await pool.connect();

  try {
    if (apply) await client.query('BEGIN');

    const matchRes = await client.query(
      `SELECT id, last_seq FROM matches WHERE id = $1${apply ? ' FOR UPDATE' : ''}`,
      [matchId]
    );

    if (matchRes.rowCount === 0) {
      if (apply) await client.query('ROLLBACK');
      logger(`Match "${matchId}" not found. Nothing to do.`);
      return {
        applied: false,
        matchId,
        legacyCycles: [],
        counts: { balls: 0, summaries: 0, predictions: 0, chatMessages: 0 },
        lastSeq: null,
      };
    }

    const lastSeqBefore = matchRes.rows[0].last_seq;

    const legacyCyclesRes = await client.query(
      `SELECT DISTINCT cycle
       FROM balls
       WHERE match_id = $1 AND ${legacyWhere}
       ORDER BY cycle ASC`,
      [matchId, configuredTeams, configuredPlayers]
    );
    const legacyCycles = legacyCyclesRes.rows.map((r) => r.cycle);

    const legacyBallsRes = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM balls
       WHERE match_id = $1 AND ${legacyWhere}`,
      [matchId, configuredTeams, configuredPlayers]
    );
    const ballsCount = legacyBallsRes.rows[0].cnt;

    let summariesCount = 0;
    let predictionsCount = 0;
    if (legacyCycles.length > 0) {
      const sumRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM innings_summaries
         WHERE match_id = $1 AND cycle = ANY($2::int[])`,
        [matchId, legacyCycles]
      );
      summariesCount = sumRes.rows[0].cnt;

      const predRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM predictions
         WHERE match_id = $1 AND cycle = ANY($2::int[])`,
        [matchId, legacyCycles]
      );
      predictionsCount = predRes.rows[0].cnt;
    }

    const firstNewBallRes = await client.query(
      `SELECT MIN(created_at) AS first_new_at
       FROM balls
       WHERE match_id = $1 AND ${nonLegacyWhere}`,
      [matchId, configuredTeams, configuredPlayers]
    );
    const firstNewAt = firstNewBallRes.rows[0].first_new_at;

    let chatMode = 'none';
    let chatCount = 0;
    if (firstNewAt) {
      chatMode = 'before_new_engine';
      const chatRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM chat_messages
         WHERE match_id = $1 AND created_at < $2`,
        [matchId, firstNewAt]
      );
      chatCount = chatRes.rows[0].cnt;
    } else if (ballsCount > 0) {
      chatMode = 'all_for_match';
      const chatRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM chat_messages
         WHERE match_id = $1`,
        [matchId]
      );
      chatCount = chatRes.rows[0].cnt;
    }

    const counts = {
      balls: ballsCount,
      summaries: summariesCount,
      predictions: predictionsCount,
      chatMessages: chatCount,
    };

    if (!apply) {
      logger(`DRY RUN for match "${matchId}" (nothing deleted):`);
      logger(`  Legacy cycles (NULL/unconfigured team or non-squad player): ${legacyCycles.length ? legacyCycles.join(', ') : 'none'}`);
      logger(`  balls (legacy): ${counts.balls}`);
      logger(`  innings_summaries (legacy cycles): ${counts.summaries}`);
      logger(`  predictions (legacy cycles): ${counts.predictions}`);
      logger(`  chat_messages (${chatMode}): ${counts.chatMessages}`);
      logger(`  matches.last_seq (kept unchanged): ${lastSeqBefore}`);
      logger('  users / ADMIN_EMAIL / judge accounts: untouched');
      logger('Run with --yes to actually delete these rows.');
      return { applied: false, matchId, legacyCycles, counts, lastSeq: lastSeqBefore, chatMode };
    }

    let deletedSummaries = 0;
    let deletedPredictions = 0;
    if (legacyCycles.length > 0) {
      const ds = await client.query(
        `DELETE FROM innings_summaries
         WHERE match_id = $1 AND cycle = ANY($2::int[])`,
        [matchId, legacyCycles]
      );
      deletedSummaries = ds.rowCount;

      const dp = await client.query(
        `DELETE FROM predictions
         WHERE match_id = $1 AND cycle = ANY($2::int[])`,
        [matchId, legacyCycles]
      );
      deletedPredictions = dp.rowCount;
    }

    const db = await client.query(
      `DELETE FROM balls
       WHERE match_id = $1 AND ${legacyWhere}`,
      [matchId, configuredTeams, configuredPlayers]
    );

    let deletedChat = 0;
    if (chatMode === 'before_new_engine') {
      const dc = await client.query(
        `DELETE FROM chat_messages
         WHERE match_id = $1 AND created_at < $2`,
        [matchId, firstNewAt]
      );
      deletedChat = dc.rowCount;
    } else if (chatMode === 'all_for_match') {
      const dc = await client.query(
        `DELETE FROM chat_messages
         WHERE match_id = $1`,
        [matchId]
      );
      deletedChat = dc.rowCount;
    }

    await client.query('COMMIT');

    const deleted = {
      balls: db.rowCount,
      summaries: deletedSummaries,
      predictions: deletedPredictions,
      chatMessages: deletedChat,
    };

    logger(`Deleted legacy data for match "${matchId}":`);
    logger(`  balls deleted: ${deleted.balls}`);
    logger(`  innings_summaries deleted: ${deleted.summaries}`);
    logger(`  predictions deleted: ${deleted.predictions}`);
    logger(`  chat_messages deleted: ${deleted.chatMessages}`);
    logger(`  matches.last_seq (kept unchanged): ${lastSeqBefore}`);
    logger('  users / ADMIN_EMAIL / judge accounts: untouched');

    return {
      applied: true,
      matchId,
      legacyCycles,
      counts: deleted,
      lastSeq: lastSeqBefore,
      chatMode,
    };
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
    .then(() => resetDemoData({ matchId: 'demo', apply }))
    .catch((err) => {
      console.error('reset-demo-data failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
