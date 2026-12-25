import { getPool } from '../db/pool.js';

const DEFAULT_CLEANUP_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const KEEP_DEMO_BALLS = 3000;
const KEEP_CHAT_PER_MATCH = 500;

let cleanupTimer = null;

/**
 * Delete old demo balls (keeping newest 3000 + any over with unscored predictions)
 * and old chat messages beyond the newest 500 per match. Never deletes predictions.
 */
export async function runCleanup({
  keepBalls = KEEP_DEMO_BALLS,
  keepChat = KEEP_CHAT_PER_MATCH,
} = {}) {
  const pool = getPool();

  const ballsRes = await pool.query(
    `DELETE FROM balls
     WHERE match_id = 'demo'
       AND seq < COALESCE(
         (SELECT MIN(seq) FROM (
            SELECT seq
            FROM balls
            WHERE match_id = 'demo'
            ORDER BY seq DESC
            LIMIT $1
          ) recent),
         0
       )
       AND NOT EXISTS (
         SELECT 1
         FROM predictions p
         WHERE p.match_id = balls.match_id
           AND p.cycle = balls.cycle
           AND p.innings = balls.innings
           AND p.over = balls.over
           AND p.points_awarded IS NULL
       )`,
    [keepBalls]
  );

  const chatRes = await pool.query(
    `DELETE FROM chat_messages
     WHERE id IN (
       SELECT id FROM (
         SELECT id,
                ROW_NUMBER() OVER (PARTITION BY match_id ORDER BY created_at DESC, id DESC) AS rn
         FROM chat_messages
       ) ranked
       WHERE rn > $1
     )`,
    [keepChat]
  );

  return {
    deletedBalls: ballsRes.rowCount ?? 0,
    deletedChat: chatRes.rowCount ?? 0,
  };
}

/**
 * Start the periodic cleanup job (runs every 10 minutes by default).
 */
export function startCleanup(intervalMs = DEFAULT_CLEANUP_INTERVAL_MS) {
  if (cleanupTimer) return;

  cleanupTimer = setInterval(async () => {
    try {
      const result = await runCleanup();
      if (result.deletedBalls > 0 || result.deletedChat > 0) {
        console.log(
          `Cleanup: removed ${result.deletedBalls} old demo balls, ${result.deletedChat} old chat messages`
        );
      }
    } catch (err) {
      console.error('Cleanup failed:', err.message);
    }
  }, intervalMs);

  cleanupTimer.unref?.();
}

/**
 * Stop the periodic cleanup job cleanly.
 */
export function stopCleanup() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}
