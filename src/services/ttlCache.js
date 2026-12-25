/**
 * Simple in-memory TTL cache (default 1000ms).
 */
export function createTtlCache(ttlMs = 1000) {
  const store = new Map();

  return {
    get(key, now = Date.now()) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (now >= entry.expiresAt) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value, now = Date.now()) {
      store.set(key, { value, expiresAt: now + ttlMs });
    },
    delete(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}
