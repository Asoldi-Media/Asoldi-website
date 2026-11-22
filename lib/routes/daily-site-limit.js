// A per-site daily request counter for site-authenticated routes. take(siteId) counts one request
// and answers { ok: true }, or { ok: false, retryAfter } (seconds until the next UTC midnight)
// once the site has made perDay requests today. At most maxSites sites are kept.
// Without file, the counts stay in this process (oldest dropped first) and nothing is written.
// With file, the counts live in that JSON file ({ day, counts }), shared by every hub process
// and kept across restarts, through the hub's locked atomic write. A disk error uses the
// in-memory counter for that call, so a fault neither opens the limit nor breaks the route.
import { updateJsonLocked } from '../../data/atomic-json.js';

export function createDailySiteLimit({ perDay = 300, maxSites = 5000, now = () => Date.now(), file = '' } = {}) {
  const counts = new Map();
  const dayOf = (at) => Math.floor(at / 86_400_000);
  const retryAfter = (at, day) => Math.max(1, Math.ceil(((day + 1) * 86_400_000 - at) / 1000));

  function takeMemory(siteId) {
    const at = now();
    const day = dayOf(at);
    const row = counts.get(siteId);
    const used = row && row.day === day ? row.used : 0;
    if (used >= perDay) return { ok: false, retryAfter: retryAfter(at, day) };
    counts.delete(siteId);
    counts.set(siteId, { day, used: used + 1 });
    while (counts.size > maxSites) counts.delete(counts.keys().next().value);
    return { ok: true };
  }

  function countsForToday(current, day) {
    if (!current || typeof current !== 'object' || Array.isArray(current) || current.day !== day) return {};
    const stored = current.counts;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
    return { ...stored };
  }

  function takeFile(siteId) {
    const at = now();
    const day = dayOf(at);
    let blocked = false;
    try {
      updateJsonLocked(file, (current) => {
        const nextCounts = countsForToday(current, day);
        const used = Number(nextCounts[siteId]) || 0;
        if (used >= perDay) {
          blocked = true;
          return undefined;
        }
        nextCounts[siteId] = used + 1;
        const ids = Object.keys(nextCounts);
        if (ids.length > maxSites) {
          ids.sort((a, b) => (Number(nextCounts[a]) || 0) - (Number(nextCounts[b]) || 0) || (a < b ? -1 : 1));
          for (let i = 0; i < ids.length - maxSites; i += 1) delete nextCounts[ids[i]];
        }
        return { day, counts: nextCounts };
      });
    } catch {
      // A disk fault must not open the limit or fail the route: this call uses the memory counter.
      return takeMemory(siteId);
    }
    if (blocked) return { ok: false, retryAfter: retryAfter(at, day) };
    return { ok: true };
  }

  return { take: file ? takeFile : takeMemory };
}
