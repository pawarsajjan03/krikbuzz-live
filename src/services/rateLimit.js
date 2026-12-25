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

/**
 * Create a sliding-window limiter with separate peek() and hit() helpers
 * (used for login so only failed attempts are counted).
 */
export function createAuthRateLimiter({
  windowMs = 15 * 60 * 1000,
  maxAttempts = 10,
} = {}) {
  const buckets = new Map();

  function prune(key, now) {
    const cutoff = now - windowMs;
    const list = (buckets.get(key) || []).filter((ts) => ts > cutoff);
    if (list.length === 0) buckets.delete(key);
    else buckets.set(key, list);
    return list;
  }

  return {
    peek(key, now = Date.now()) {
      const list = prune(key, now);
      if (list.length >= maxAttempts) {
        const retryAfterMs = list[0] + windowMs - now;
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }
      return { allowed: true, retryAfter: 0 };
    },
    hit(key, now = Date.now()) {
      const list = prune(key, now);
      list.push(now);
      buckets.set(key, list);
    },
  };
}
