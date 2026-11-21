// A per-site daily request counter for site-authenticated routes. Memory only: nothing is written to
// disk, so a refused request leaves every data file as it was. `take(siteId)` counts one request and
// answers { ok: true }, or { ok: false, retryAfter } (seconds to the next UTC midnight) once the site
// has made `perDay` requests in the UTC day. At most `maxSites` sites are kept, oldest dropped first.
export function createDailySiteLimit({ perDay = 300, maxSites = 5000, now = () => Date.now() } = {}) {
  const counts = new Map();
  const dayOf = (at) => Math.floor(at / 86_400_000);
  return {
    take(siteId) {
      const at = now();
      const day = dayOf(at);
      const row = counts.get(siteId);
      const used = row && row.day === day ? row.used : 0;
      if (used >= perDay) return { ok: false, retryAfter: Math.max(1, Math.ceil(((day + 1) * 86_400_000 - at) / 1000)) };
      counts.delete(siteId);
      counts.set(siteId, { day, used: used + 1 });
      while (counts.size > maxSites) counts.delete(counts.keys().next().value);
      return { ok: true };
    },
  };
}
