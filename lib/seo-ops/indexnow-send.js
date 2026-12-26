/**
 * Search index ping for one site: the pinned POST fetch, and one submit function behind the
 * seo.indexNow switch. Nothing here runs at import and nothing is on a timer.
 *
 * createPinnedPost() returns a fetch function for pingIndexNow (lib/seo-ops/indexnow.js):
 *  - only POST, only https, only port 443, no credentials in the URL;
 *  - only the hosts in ALLOWED_HOSTS, matched exactly. The host is never built from a site record,
 *    a request field or a redirect, so nothing a caller supplies reaches the connection target;
 *  - the host is resolved once and every address is checked; the socket connects to the address that
 *    was checked, so there is no second lookup;
 *  - a redirect is never followed (the answer is handed back as it is, without a request to the new place);
 *  - the whole call is cut off after the time limit, and the answer is read only up to a size cap.
 *
 * submitIndexNow() sends nothing in safe mode and nothing while the switch is off or paused. Shadow
 * builds the payload and records what would be sent. Live sends it once through the pinned fetch.
 *
 * Live sends are also held back by a limit that survives a restart and is shared by every process that
 * reads the same site file: one send per site and endpoint per 60 s, and a small daily count per site and
 * endpoint (SEND_LIMITS.dailyCap). The last-send time and the day's count sit in the site's search index
 * record (`indexNow.throttle`), and they are written, under the store's lock and with its atomic replace,
 * before the call is made. When that write fails the send does not happen. A missing or unusable
 * `throttle` node counts as no stamp, and a stamp more than one window in the future is ignored.
 */
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isSafeModeActive } from '../safe-mode.js';
import { buildIndexNowPayload, isValidIndexNowKey, pingIndexNow } from './indexnow.js';
import { isBlockedAddress } from './safe-fetch.js';
import { lifecycleStopReason } from './job-gating.js';
import { siteOrigin } from './live-audit.js';
import { isLiveSiteRecord } from './live-site.js';
import { siteWithLifecycleStops } from './store.js';

export const ALLOWED_HOSTS = Object.freeze(['api.indexnow.org', 'www.bing.com', 'yandex.com', 'search.seznam.cz']);
export const SEND_LIMITS = Object.freeze({
  timeoutMs: 10_000,
  // The pinned fetch gives up a little before the ping's own 10 s limit, so a timeout is reported as a timeout.
  pinnedTimeoutMs: 9_500,
  maxResponseBytes: 16 * 1024,
  maxRequestBytes: 1024 * 1024,
  // At most one send per site and endpoint inside this window, kept in the store.
  throttleWindowMs: 60_000,
  // Sends per site and endpoint per UTC day. A caller may lower it or raise it up to maxDailyCap.
  dailyCap: 10,
  maxDailyCap: 50,
});
// The longest endpoint text the ping accepts (the same limit as the ping's own check).
const MAX_ENDPOINT_CHARS = 200;

export const DEFAULT_ENDPOINT = 'https://api.indexnow.org/indexnow';
const HISTORY_MAX = 10;
const SAMPLE_MAX = 5;
const SAMPLE_URL_CHARS = 200;
// Errors the pinned fetch raises on purpose. Their code is shown as the reason instead of `network`.
const PINNED_CODES = new Set(['host_not_allowed', 'blocked_address', 'dns_failed', 'timeout', 'bad_url', 'bad_method', 'bad_body']);
const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;

function sendError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function allowedTarget(raw) {
  let url;
  try {
    url = new URL(String(raw ?? ''));
  } catch {
    throw sendError('bad_url', 'Not a URL.');
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (url.protocol !== 'https:') throw sendError('bad_url', 'Only https.');
  if (url.username || url.password) throw sendError('bad_url', 'No credentials.');
  if (url.port !== '') throw sendError('bad_url', 'No port.');
  if (!ALLOWED_HOSTS.includes(host)) throw sendError('host_not_allowed', 'Host is not on the list.');
  return { host, path: `${url.pathname || '/'}${url.search || ''}` };
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function dayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function resolvedDailyCap(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return SEND_LIMITS.dailyCap;
  return Math.min(n, SEND_LIMITS.maxDailyCap);
}

/** One stored row, or null when it is not usable. A row that cannot be read counts as no stamp. */
function cleanRow(row) {
  if (!isRecord(row)) return null;
  const at = Number.isFinite(row.at) ? row.at : null;
  const day = typeof row.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.day) ? row.day : '';
  const count = Number.isInteger(row.count) && row.count >= 0 ? row.count : 0;
  return { at, day, count };
}

/** The stored table, reduced to the allowed endpoint hosts with usable rows only. */
function cleanTable(raw) {
  const table = {};
  for (const host of ALLOWED_HOSTS) {
    const row = cleanRow(raw?.[host]);
    if (row) table[host] = row;
  }
  return table;
}

/**
 * Decide, and in the same locked update stamp, one live send. Returns 'ok', 'throttled', 'daily-cap'
 * or 'store-failed'. Nothing is written for a held-back send. A store that is missing, cannot be read
 * or fails to write gives 'store-failed' (a missing store throws inside the try), so the caller does not send.
 */
async function claimSend(store, siteKey, endpointHost, atMs, cap) {
  if (!KEY_RE.test(String(siteKey || ''))) return 'store-failed';
  let verdict = 'store-failed';
  try {
    await store.updateSite(siteKey, (doc) => {
      const prior = isRecord(doc.indexNow) ? doc.indexNow : {};
      const table = cleanTable(prior.throttle);
      const row = table[endpointHost];
      const age = row && row.at !== null ? atMs - row.at : null;
      // A stamp in the future beyond one window cannot be right and is ignored; one inside it still holds.
      if (age !== null && age > -SEND_LIMITS.throttleWindowMs && age < SEND_LIMITS.throttleWindowMs) {
        verdict = 'throttled';
        return null;
      }
      const day = dayOf(atMs);
      const count = row && row.day === day ? row.count : 0;
      if (count >= cap) {
        verdict = 'daily-cap';
        return null;
      }
      table[endpointHost] = { at: atMs, day, count: count + 1 };
      doc.indexNow = { ...prior, throttle: table };
      verdict = 'ok';
      return undefined;
    });
  } catch {
    return 'store-failed';
  }
  return verdict;
}

function recordFamily(row) {
  return Number(row.family) || (String(row.address).includes(':') ? 6 : 4);
}

/**
 * One address the host resolves to, after every address was checked. Throws when any is private or reserved.
 * The first IPv4 address is used when there is one, else the first address, so a host with a broken
 * IPv6 route still connects.
 */
async function pinHost(host, lookup) {
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw sendError('dns_failed', 'Lookup failed.');
  }
  records = (Array.isArray(records) ? records : [records]).filter((row) => row && row.address);
  if (!records.length) throw sendError('dns_failed', 'No address.');
  if (records.some((row) => isBlockedAddress(row.address))) throw sendError('blocked_address', 'Address is not public.');
  const chosen = records.find((row) => recordFamily(row) === 4) || records[0];
  return { address: String(chosen.address), family: recordFamily(chosen) };
}

/**
 * A POST-only fetch function for pingIndexNow. `lookup` and `transport` are injected by tests; the
 * defaults are the system lookup and https.request.
 */
export function createPinnedPost({
  lookup = dnsLookup,
  transport = https.request,
  timeoutMs = SEND_LIMITS.pinnedTimeoutMs,
  maxResponseBytes = SEND_LIMITS.maxResponseBytes,
  maxRequestBytes = SEND_LIMITS.maxRequestBytes,
} = {}) {
  const limit = Math.max(1, Math.min(Number(timeoutMs) || SEND_LIMITS.pinnedTimeoutMs, SEND_LIMITS.pinnedTimeoutMs));
  const cap = Math.max(1, Math.min(Number(maxResponseBytes) || SEND_LIMITS.maxResponseBytes, SEND_LIMITS.maxResponseBytes));
  const requestCap = Math.max(1, Math.min(Number(maxRequestBytes) || SEND_LIMITS.maxRequestBytes, SEND_LIMITS.maxRequestBytes));

  return async function pinnedPost(rawUrl, init = {}) {
    if (String(init?.method || '').toUpperCase() !== 'POST') throw sendError('bad_method', 'POST only.');
    const body = init?.body;
    if (typeof body !== 'string' || Buffer.byteLength(body) > requestCap) throw sendError('bad_body', 'Body is missing or too large.');
    const target = allowedTarget(rawUrl);
    const controller = new AbortController();
    let timer;
    const timedOut = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(sendError('timeout', 'Timed out.'));
      }, limit);
    });
    try {
      const work = (async () => {
        const pinned = await pinHost(target.host, lookup);
        return new Promise((resolve, reject) => {
          const req = transport({
            protocol: 'https:',
            hostname: target.host,
            port: 443,
            path: target.path,
            method: 'POST',
            agent: false,
            signal: controller.signal,
            servername: target.host,
            // Connect to the address that was checked: no second resolution.
            lookup: (_name, options, callback) => {
              if (options && options.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
              else callback(null, pinned.address, pinned.family);
            },
            // Fixed headers. Nothing the caller passes in init.headers is sent.
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              'accept-encoding': 'identity',
              'user-agent': 'AsoldiIndexPing/1.0 (+https://asoldi.com)',
              host: target.host,
            },
          }, (res) => {
            const status = Number(res.statusCode) || 0;
            if (status >= 300 && status < 400) {
              // Never follow and never read the body of a redirect.
              res.destroy();
              req.destroy();
              resolve({ status, ok: false, redirected: true, bytes: 0, truncated: false });
              return;
            }
            let bytes = 0;
            let done = false;
            const finish = (truncated) => {
              if (done) return;
              done = true;
              resolve({ status, ok: status >= 200 && status < 300, redirected: false, bytes, truncated });
            };
            res.on('data', (chunk) => {
              if (done) return;
              bytes += chunk.length;
              if (bytes > cap) {
                bytes = cap;
                res.destroy();
                req.destroy();
                finish(true);
              }
            });
            // A drop before the whole answer arrived is a failure, even after a 2xx status line.
            const dropped = () => {
              if (done) return;
              done = true;
              reject(sendError('network', 'incomplete'));
            };
            res.on('end', () => finish(false));
            res.on('close', () => (res.complete === true ? finish(false) : dropped()));
            res.on('error', dropped);
          });
          req.on('error', (error) => reject(sendError('network', String(error?.code || 'network'))));
          req.end(body);
        });
      })();
      work.catch(() => {});
      return await Promise.race([work, timedOut]);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}

/** 'off', 'paused', 'shadow' or 'live'. Anything but the exact mode live counts as shadow. */
export function indexNowSwitchMode(settings) {
  const node = settings?.seo?.indexNow;
  if (!node || typeof node !== 'object' || Array.isArray(node) || node.enabled !== true) return 'off';
  if (node.paused) return 'paused';
  return node.mode === 'live' ? 'live' : 'shadow';
}

function clockIso(now) {
  const value = typeof now === 'function' ? now() : now;
  const ms = value instanceof Date ? value.getTime() : Number(value);
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

/** `last` always shows the latest outcome. Only an entry with `history: true` is added to the kept list. */
async function record(store, siteKey, entry, { history: keep = true } = {}) {
  if (!store || typeof store.updateSite !== 'function' || !KEY_RE.test(String(siteKey || ''))) return false;
  try {
    await store.updateSite(siteKey, (doc) => {
      const prior = doc.indexNow && typeof doc.indexNow === 'object' && !Array.isArray(doc.indexNow) ? doc.indexNow : {};
      const history = Array.isArray(prior.history) ? prior.history : [];
      doc.indexNow = keep
        ? { ...prior, last: entry, history: [...history, entry].slice(-HISTORY_MAX) }
        : { ...prior, last: entry };
    });
    return true;
  } catch {
    return false;
  }
}

function storedKey(store, siteKey) {
  try {
    const doc = store && typeof store.readSite === 'function' ? store.readSite(siteKey) : null;
    return typeof doc?.indexNow?.key === 'string' ? doc.indexNow.key : '';
  } catch {
    return '';
  }
}

/**
 * Tell the search hosts about a site's public pages.
 * Result: { ok, mode, reason?, sent, wouldSend?, dropped?, status?, recorded? }.
 * Safe mode, an off or paused switch, a site without a public host and a site that is not live (reason
 * `not-live`) send nothing and record nothing.
 * Shadow records what would be sent and makes no call. Live makes one call through the pinned fetch.
 * Before a live call the stored hold-back is checked and stamped (reason `throttled` or `daily-cap` when it
 * holds, `store-failed` when it cannot be written; none of these sends). `endpoint` must be on the host
 * list (else `bad_endpoint`); `dailyCap` lowers or raises the daily count. `fetchFn` replaces the pinned fetch in tests.
 */
export async function submitIndexNow({
  site,
  siteKey,
  key,
  urls,
  settings,
  safeMode,
  store = null,
  fetchFn = null,
  lookup,
  transport,
  now,
  endpoint,
  dailyCap,
} = {}) {
  const safe = typeof safeMode === 'boolean' ? safeMode : isSafeModeActive();
  if (safe) return { ok: false, mode: 'off', reason: 'safe-mode', sent: 0 };
  const mode = indexNowSwitchMode(settings);
  if (mode === 'off' || mode === 'paused') return { ok: false, mode, reason: mode, sent: 0 };
  const origin = siteOrigin(site);
  if (!origin) return { ok: false, mode, reason: 'no-host', sent: 0 };
  // Only a live site is pinged: not a test site, a site in development, a site whose hub services are off,
  // or a site with a lifecycle stop (a stop file that cannot be read counts as a stop). This holds in shadow too.
  if (!isLiveSiteRecord(site) || lifecycleStopReason(siteWithLifecycleStops(site, siteKey, store), 'live-audit')) {
    return { ok: false, mode, reason: 'not-live', sent: 0 };
  }
  const host = origin.hostname;
  const useKey = isValidIndexNowKey(key) ? key : storedKey(store, siteKey);
  if (!isValidIndexNowKey(useKey)) return { ok: false, mode, reason: 'no-key', sent: 0 };
  const list = Array.isArray(urls) && urls.length ? urls : [`https://${host}/`];

  let payload;
  try {
    payload = buildIndexNowPayload({ host, key: useKey, urls: list });
  } catch (error) {
    return { ok: false, mode, reason: String(error?.code || 'bad_host'), sent: 0 };
  }
  const at = clockIso(now);
  const dropped = Math.max(0, list.length - payload.urlList.length);

  if (mode === 'shadow') {
    const recorded = await record(store, siteKey, {
      at,
      mode: 'shadow',
      host: payload.host,
      keyPresent: true,
      wouldSend: payload.urlList.length,
      dropped,
      urls: payload.urlList.slice(0, SAMPLE_MAX).map((url) => url.slice(0, SAMPLE_URL_CHARS)),
    });
    return { ok: true, mode: 'shadow', sent: 0, wouldSend: payload.urlList.length, dropped, recorded };
  }

  // The same value is checked here and handed to the ping, so both use one endpoint. A value that is not a
  // string, or is longer than the ping accepts, is refused before anything is stored.
  const named = endpoint !== undefined && endpoint !== null && endpoint !== '';
  let endpointHost = '';
  try {
    if (named && (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_CHARS)) throw sendError('bad_url', 'Bad endpoint.');
    endpointHost = allowedTarget(named ? endpoint : DEFAULT_ENDPOINT).host;
  } catch {
    return { ok: false, mode, reason: 'bad_endpoint', sent: 0 };
  }
  // The durable hold-back runs before anything is sent. When it cannot be stamped, nothing is sent.
  // The cross-process lock behind this claim is pinned in scripts/seo-ops-store.test.mjs (the tests with a writer in another process).
  const claim = await claimSend(store, siteKey, endpointHost, Date.parse(at), resolvedDailyCap(dailyCap));
  if (claim === 'store-failed') return { ok: false, mode: 'live', reason: 'store-failed', sent: 0, recorded: false };
  if (claim !== 'ok') {
    const held = await record(store, siteKey, { at, mode: 'live', host: payload.host, ok: false, status: null, sent: 0, dropped, reason: claim }, { history: false });
    return { ok: false, mode: 'live', status: null, sent: 0, dropped, reason: claim, recorded: held };
  }

  const inner = typeof fetchFn === 'function' ? fetchFn : createPinnedPost({ lookup, transport });
  // pingIndexNow turns every fetch failure into `network`. Keep the code of the ones raised on purpose.
  let failure = '';
  const post = async (url, init) => {
    try {
      return await inner(url, init);
    } catch (error) {
      const code = String(error?.code || '');
      if (PINNED_CODES.has(code)) failure = code;
      throw error;
    }
  };
  // The stored claim above is the only hold on this path, so the ping gets a fresh in-memory map each call.
  const result = await pingIndexNow({ host, key: useKey, urls: list, endpoint: named ? endpoint : undefined, fetchFn: post, now, state: new Map() });
  const reason = result.reason === 'network' && failure ? failure : result.reason;
  // Only a call that got an answer is kept in the history. A held-back or failed call shows in `last` alone.
  const answered = Number.isInteger(result.status);
  const recorded = await record(store, siteKey, {
    at,
    mode: 'live',
    host: payload.host,
    ok: result.ok,
    status: result.status,
    sent: result.sent,
    dropped: result.dropped,
    reason,
  }, { history: answered });
  return { ok: result.ok, mode: 'live', status: result.status, sent: result.sent, dropped: result.dropped, reason, recorded };
}
