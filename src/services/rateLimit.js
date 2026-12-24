const WINDOW_MS = 10_000;
const MAX_MESSAGES = 5;

/**
 * Create an in-memory sliding-window rate limiter (5 msgs / 10s per user per match).
 */
export function createChatRateLimiter({
  windowMs = WINDOW_MS,
  maxMessages = MAX_MESSAGES,
} = {}) {
  const buckets = new Map();

  return {
    check(userId, matchId, now = Date.now()) {
      const key = `${userId}:${matchId}`;
      const cutoff = now - windowMs;
      const timestamps = (buckets.get(key) || []).filter((ts) => ts > cutoff);

      if (timestamps.length >= maxMessages) {
        buckets.set(key, timestamps);
        const retryAfterMs = timestamps[0] + windowMs - now;
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }

      timestamps.push(now);
      buckets.set(key, timestamps);
      return { allowed: true, retryAfter: 0 };
    },
  };
}
