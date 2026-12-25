import { getPool } from '../db/pool.js';

const BREAKER_DURATION_MS = 60_000;

let currentDay = todayUtc();
let totalCallsToday = 0;
let commentaryCallsToday = 0;
let commentaryBreakerUntil = 0;
let lastErrorStatus = null;

function todayUtc(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function getPositiveInt(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function ensureDay(now = Date.now()) {
  const day = todayUtc(now);
  if (day !== currentDay) {
    currentDay = day;
    totalCallsToday = 0;
    commentaryCallsToday = 0;
  }
  return day;
}

/**
 * Return configured LLM rate/budget limits.
 */
export function getLlmLimits() {
  const commentaryPerMin = getPositiveInt('COMMENTARY_LLM_PER_MIN', 4);
  const commentaryPerDay = getPositiveInt('COMMENTARY_LLM_PER_DAY', 300);
  const dailySoftLimit = getPositiveInt('LLM_DAILY_SOFT_LIMIT', 1000);
  const commentarySoftCap = Math.floor(dailySoftLimit * 0.7);
  return {
    commentaryPerMin,
    commentaryPerDay,
    dailySoftLimit,
    commentarySoftCap,
  };
}

/**
 * Load today's usage count from Postgres so restarts preserve the daily budget.
 */
export async function loadTodayLlmUsage() {
  const day = ensureDay();
  try {
    const res = await getPool().query(
      'SELECT total_calls, commentary_calls FROM llm_usage WHERE day = $1',
      [day]
    );
    if (res.rowCount > 0) {
      totalCallsToday = Math.max(totalCallsToday, res.rows[0].total_calls);
      commentaryCallsToday = Math.max(commentaryCallsToday, res.rows[0].commentary_calls);
    }
  } catch (err) {
    console.warn(`Could not load llm_usage: ${err.message}`);
  }
}

/**
 * Check whether commentary is allowed to make an LLM call right now.
 */
export function canCommentaryUseBudget(
  now = Date.now(),
  snapshot = { total: totalCallsToday, commentary: commentaryCallsToday, breakerUntil: commentaryBreakerUntil }
) {
  ensureDay(now);
  const { commentaryPerDay, commentarySoftCap } = getLlmLimits();

  if (now < snapshot.breakerUntil) {
    return { allowed: false, reason: 'breaker_open' };
  }
  if (snapshot.commentary >= commentaryPerDay) {
    return { allowed: false, reason: 'daily_commentary_limit' };
  }
  if (snapshot.total >= commentarySoftCap) {
    return { allowed: false, reason: 'reserved_quota' };
  }
  return { allowed: true, reason: null };
}

/**
 * Record an LLM call in memory and persist it asynchronously in Postgres.
 */
export function recordLlmCall(category = 'other', now = Date.now()) {
  const day = ensureDay(now);
  const isCommentary = category === 'commentary';
  totalCallsToday += 1;
  if (isCommentary) commentaryCallsToday += 1;

  getPool()
    .query(
      `INSERT INTO llm_usage (day, total_calls, commentary_calls, updated_at)
       VALUES ($1, 1, $2, NOW())
       ON CONFLICT (day)
       DO UPDATE SET
         total_calls = llm_usage.total_calls + 1,
         commentary_calls = llm_usage.commentary_calls + EXCLUDED.commentary_calls,
         updated_at = NOW()`,
      [day, isCommentary ? 1 : 0]
    )
    .catch(() => {
      // Non-fatal: in-memory counter remains accurate for this process
    });
}

/**
 * Record the last HTTP error status from the LLM provider.
 * On HTTP 429 for commentary, opens a 60-second circuit breaker with one short log line.
 */
export function recordLlmError(status, category = 'other', now = Date.now()) {
  if (Number.isInteger(status)) {
    lastErrorStatus = status;
  }
  if (status === 429 && category === 'commentary') {
    const alreadyOpen = now < commentaryBreakerUntil;
    commentaryBreakerUntil = now + BREAKER_DURATION_MS;
    if (!alreadyOpen) {
      console.warn('Commentary LLM paused for 60s due to HTTP 429');
    }
  }
}

/**
 * Return current LLM quota status for the admin endpoint (no secrets).
 */
export function getLlmStatus(now = Date.now()) {
  const day = ensureDay(now);
  const breakerOpen = now < commentaryBreakerUntil;
  return {
    day,
    callsToday: {
      total: totalCallsToday,
      commentary: commentaryCallsToday,
    },
    limits: getLlmLimits(),
    breakerOpen,
    breakerUntil: breakerOpen ? new Date(commentaryBreakerUntil).toISOString() : null,
    lastErrorStatus,
  };
}

/**
 * Reset in-memory state (used by unit tests only).
 */
export function resetLlmBudgetForTests({
  total = 0,
  commentary = 0,
  breakerUntil = 0,
  errorStatus = null,
} = {}) {
  currentDay = todayUtc();
  totalCallsToday = total;
  commentaryCallsToday = commentary;
  commentaryBreakerUntil = breakerUntil;
  lastErrorStatus = errorStatus;
}
