// A per-site daily request counter for site-authenticated routes. take(siteId) counts one request
// and answers { ok: true }, or { ok: false, retryAfter } (seconds until the next UTC midnight)
// once the site has made perDay requests today. At most maxSites sites are kept.
// Without file, the counts stay in this process (oldest dropped first) and nothing is written.
// With file, the counts live in that JSON file ({ day, counts }), shared by every hub process
// and kept across restarts, through the hub's locked atomic write. A disk error uses the
// in-memory counter for that call, started from the count last read from the file today (or from
// the cap when no read worked today, so a disk fault fails closed, never open), and logs one warning
// per process. A damaged file does not reset the counts: this process keeps its last good view for
// the day and logs one warning. A process that never read a good file cannot know the old counts.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { updateJsonLocked } from '../../data/atomic-json.js';

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

export function createDailySiteLimit({ perDay = 300, maxSites = 5000, now = () => Date.now(), file = '' } = {}) {
  const counts = new Map();
  let lastGood = null; // { day, counts }: what this process last read from the file
  let warnedFault = false;
  let warnedDamaged = false;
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

  function warnOnce(kind, text) {
    if (kind === 'fault' ? warnedFault : warnedDamaged) return;
    if (kind === 'fault') warnedFault = true;
    else warnedDamaged = true;
    console.warn(`[daily-site-limit] ${text}`);
  }

  function seedMemory(siteId, day) {
    const row = counts.get(siteId);
    const sameDay = row && row.day === day;
    const read = lastGood && lastGood.day === day ? Number(lastGood.counts[siteId]) || 0 : null;
    // The memory count can be stale (counted before the file worked again), so take the higher of the two.
    if (sameDay && read === null) return;
    const used = read === null ? perDay : Math.max(sameDay ? row.used : 0, read);
    counts.delete(siteId);
    counts.set(siteId, { day, used });
  }

  function takeFile(siteId) {
    const at = now();
    const day = dayOf(at);
    let blocked = false;
    try {
      updateJsonLocked(file, (current) => {
        const nextCounts = countsForToday(current, day);
        const damaged = existsSync(file) && (!current || typeof current.day !== 'number' || !isPlainObject(current.counts));
        if (damaged) {
          warnOnce('damaged', `the count file ${basename(file)} is damaged; keeping this process's last good counts for today`);
          if (lastGood && lastGood.day === day) {
            for (const [id, n] of Object.entries(lastGood.counts)) nextCounts[id] = Math.max(Number(nextCounts[id]) || 0, Number(n) || 0);
          }
        }
        lastGood = { day, counts: { ...nextCounts } };
        const used = Number(nextCounts[siteId]) || 0;
        if (used >= perDay) {
          blocked = true;
          return undefined;
        }
        nextCounts[siteId] = used + 1;
        // Prune the smallest counts, never the site just counted.
        const ids = Object.keys(nextCounts).filter((id) => id !== siteId);
        if (ids.length + 1 > maxSites) {
          ids.sort((a, b) => (Number(nextCounts[a]) || 0) - (Number(nextCounts[b]) || 0) || (a < b ? -1 : 1));
          for (let i = 0; i < ids.length + 1 - maxSites; i += 1) delete nextCounts[ids[i]];
        }
        lastGood = { day, counts: { ...nextCounts } };
        return { day, counts: nextCounts };
      });
    } catch {
      // A disk fault must not open the limit: the memory counter starts from the last count read today,
      // or from the cap when nothing was read (refusing is safer than a fresh allowance in every process).
      warnOnce('fault', 'the count file cannot be used; counting in memory for this process');
      seedMemory(siteId, day);
      return takeMemory(siteId);
    }
    if (blocked) return { ok: false, retryAfter: retryAfter(at, day) };
    return { ok: true };
  }

  return { take: file ? takeFile : takeMemory };
}
