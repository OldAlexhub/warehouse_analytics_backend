// Small in-memory result cache for warehouse queries. Entries expire after a
// while, and every entry that read a table is dropped as soon as that table
// receives a new load, so cached answers never hide fresh data for long.

export function createQueryCache({ ttlMs = 15 * 60 * 1000, maxEntries = 400 } = {}) {
  const entries = new Map(); // key -> { at, value, tables }
  const pending = new Map(); // key -> Promise (identical concurrent requests share one query)

  function get(key) {
    const hit = entries.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > ttlMs) { entries.delete(key); return null; }
    entries.delete(key); entries.set(key, hit); // keep recently used entries at the end
    return hit;
  }

  async function through(key, tables, compute, { fresh = false } = {}) {
    if (!fresh) {
      const hit = get(key);
      if (hit) return { ...hit.value, cached: true, cachedAt: new Date(hit.at).toISOString() };
      if (pending.has(key)) return pending.get(key);
    }
    const job = (async () => {
      const value = await compute();
      entries.set(key, { at: Date.now(), value, tables });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      return { ...value, cached: false };
    })();
    pending.set(key, job);
    try { return await job; } finally { pending.delete(key); }
  }

  function invalidateTable(tableId) {
    for (const [key, entry] of entries) if (entry.tables.includes(tableId)) entries.delete(key);
  }

  return { through, invalidateTable, clear: () => entries.clear(), size: () => entries.size };
}
