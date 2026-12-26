/**
 * IndexNow key file and one submission ping.
 *
 * The helpers are pure. pingIndexNow POSTs only through the fetch function it is
 * given, and it never calls the network on its own. Nothing here runs at import.
 * A publish path decides whether to call it; this file does not.
 *
 * Hooks: the real caller must wrap a pinned, SSRF-guarded POST (safeFetch is GET-only).
 */
import { randomBytes } from 'node:crypto';
import { domainToASCII } from 'node:url';

const ENDPOINT = 'https://api.indexnow.org/indexnow';
const ENDPOINT_HOSTS = new Set(['api.indexnow.org', 'www.bing.com', 'yandex.com', 'search.seznam.cz']);
const TIMED_OUT = Object.freeze({ timedOut: true });
const MAX_URLS = 10_000;
const MAX_URL_CHARS = 2048;
const MAX_TEXT = 200;
const THROTTLE_MS = 60_000;
const TIMEOUT_MS = 10_000;
const CONTROL = /[\u0000-\u001F\u007F]/g;
// A path segment with one of these names is never submitted: the staff areas, and the shop and account
// pages the client site serves under its default routes (cart, checkout and account, in each site language).
const PRIVATE_SEGMENTS = new Set([
  'admin', 'preview', 'cms',
  'cart', 'handlekurv', 'varukorg', 'kurv', 'warenkorb',
  'checkout', 'kasse', 'kassa',
  'account', 'min-side', 'mina-sidor', 'min-konto', 'konto',
]);
const TRAILING_NOISE = /[.\s]+$/;
// C0 controls (NUL included), DEL, the C1 next-line control, and every format character (Unicode category Cf:
// zero-width and joiner marks, direction marks and overrides, word joiners, the byte order mark) except the
// soft hyphen, which ordinary words use. The tag characters (U+E0020 to U+E007F) are format characters, so a
// subdivision flag emoji (a black flag plus tags) in a path is refused too; that is intended.
const UNSAFE_PATH_CHAR = /[\u0000-\u001F\u007F\u0085]|(?!\u00AD)\p{Cf}/u;
const KEY_RE = /^[A-Za-z0-9-]{8,128}$/;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const STATUS_REASONS = Object.freeze({
  400: 'bad_request',
  403: 'key_rejected',
  422: 'url_mismatch',
  429: 'rate_limited',
});

const defaultState = new Map();

function fail(code, message) {
  const error = new Error(String(message).replace(CONTROL, '').slice(0, MAX_TEXT));
  error.code = code;
  return error;
}

function keyLocationFor(host, key) {
  return `https://${host}/${key}.txt`;
}

/** 8 to 128 chars: a-z, A-Z, 0-9 and dash. */
export function isValidIndexNowKey(key) {
  return typeof key === 'string' && KEY_RE.test(key);
}

/** 32 lowercase hex chars. Uses crypto.randomBytes only when no function is passed. */
export function generateIndexNowKey(randomBytesFn) {
  const source = randomBytesFn === undefined ? randomBytes : randomBytesFn;
  if (typeof source !== 'function') throw fail('bad_key', 'Key source must be a function.');
  const bytes = source(16);
  let hex = '';
  try {
    hex = Buffer.from(bytes).toString('hex');
  } catch {
    throw fail('bad_key', 'Key source must return 16 bytes.');
  }
  if (!/^[0-9a-f]{32}$/.test(hex)) throw fail('bad_key', 'Key source must return 16 bytes.');
  return hex;
}

/** `{ path, body }` for the root key file. The body is the key and nothing else. */
export function indexNowKeyFile(key) {
  if (!isValidIndexNowKey(key)) throw fail('bad_key', 'Key must be 8-128 letters, digits or dashes.');
  return { path: `${key}.txt`, body: key };
}

function normalizeHost(host) {
  if (typeof host !== 'string') return '';
  const cleaned = host.replace(CONTROL, '').trim().toLowerCase().replace(/\.+$/, '');
  if (!cleaned || cleaned.length > 253 || /[:/\\@\s]/.test(cleaned)) return '';
  let ascii = '';
  try {
    ascii = domainToASCII(cleaned);
  } catch {
    return '';
  }
  ascii = String(ascii || '').toLowerCase().replace(/\.+$/, '');
  if (!ascii || ascii.length > 253 || !HOST_RE.test(ascii)) return '';
  return ascii;
}

const MAX_DECODE_ROUNDS = 5;

// Percent-decoding that does not give up on one bad sequence: valid ASCII escapes are decoded one by one.
function decodeOnce(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/%([0-7][0-9a-f])/gi, (_all, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/**
 * True when the path has a private segment (see PRIVATE_SEGMENTS), or cannot be settled. The path is decoded until
 * it stops changing (a path still changing after a few rounds is refused), then split on slash and
 * backslash. A path holding a control or format character (the soft hyphen aside) is refused. Each segment loses its path parameters (everything
 * after `;`) and then its trailing dots and whitespace, and is compared without case.
 */
function hasPrivateSegment(pathname) {
  let text = String(pathname || '');
  for (let round = 0; ; round += 1) {
    const next = decodeOnce(text);
    if (next === text) break;
    if (round >= MAX_DECODE_ROUNDS) return true;
    text = next;
  }
  // A control or invisible format character has no place in a path, so a path that holds one is refused
  // whatever the segment is.
  if (UNSAFE_PATH_CHAR.test(text)) return true;
  return text.split(/[/\\]/).some((part) => {
    // Trailing dots and whitespace go together (`admin. `, `admin .` and `admin.` are all `admin`).
    const name = part.split(';')[0].toLowerCase().replace(TRAILING_NOISE, '').trim();
    return PRIVATE_SEGMENTS.has(name);
  });
}

function canonicalUrl(raw, host) {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(CONTROL, '').trim();
  if (!text || text.length > MAX_URL_CHARS) return '';
  let url;
  try {
    url = new URL(text);
  } catch {
    return '';
  }
  const hostname = url.hostname.replace(/\.+$/, '');
  // A non-empty port is a different origin: https://host:8443/a is not this host.
  if (url.protocol !== 'https:' || url.username || url.password || url.port !== '' || hostname !== host) return '';
  if (hasPrivateSegment(url.pathname)) return '';
  // The trailing dot is the same host. Drop the fragment and the query string: neither is a different page to submit.
  url.hostname = hostname;
  url.hash = '';
  url.search = '';
  const href = url.href;
  if (!href || href.length > MAX_URL_CHARS) return '';
  return href;
}

function selectUrls(host, urls) {
  const list = Array.isArray(urls) ? urls : [];
  const urlList = [];
  const seen = new Set();
  for (let i = 0; i < list.length && urlList.length < MAX_URLS; i += 1) {
    const href = canonicalUrl(list[i], host);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    urlList.push(href);
  }
  return { urlList, dropped: list.length - urlList.length };
}

function prepare({ host, key, urls } = {}) {
  const normalized = normalizeHost(host);
  if (!normalized) throw fail('bad_host', 'Host must be a domain name.');
  if (!isValidIndexNowKey(key)) throw fail('bad_key', 'Key must be 8-128 letters, digits or dashes.');
  const { urlList, dropped } = selectUrls(normalized, urls);
  if (!urlList.length) throw fail('no_urls', 'No https URLs on this host to submit.');
  return {
    payload: {
      host: normalized,
      key,
      keyLocation: keyLocationFor(normalized, key),
      urlList,
    },
    sent: urlList.length,
    dropped,
  };
}

/**
 * `{ host, key, keyLocation, urlList }`.
 * urlList is https, this host only, without query string or fragment, without private path segments
 * (admin, preview, cms, and the cart, checkout and account pages), deduped, at most 10000, each URL at most 2048 chars.
 * Throws Error with code bad_host, bad_key or no_urls.
 */
export function buildIndexNowPayload(input) {
  return prepare(input).payload;
}

/** Seed block fields, or null when the key or the host cannot be used. */
export function indexNowSeedFields(key, host) {
  if (!isValidIndexNowKey(key)) return null;
  const normalized = normalizeHost(host);
  if (!normalized) return null;
  return { keyFile: `${key}.txt`, keyLocation: keyLocationFor(normalized, key) };
}

function clockMs(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return Date.now();
}

function readStamp(state, host) {
  if (state instanceof Map) return state.get(host);
  if (state && typeof state === 'object') return state[host];
  return defaultState.get(host);
}

function writeStamp(state, host, at) {
  if (state instanceof Map) state.set(host, at);
  else if (state && typeof state === 'object') state[host] = at;
  else defaultState.set(host, at);
}

function resolveTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return TIMEOUT_MS;
  return Math.min(n, TIMEOUT_MS);
}

/**
 * A missing endpoint uses the default. Any other value is used only when it is
 * https, with no user, password or port, and the host is exactly api.indexnow.org,
 * www.bing.com, yandex.com or search.seznam.cz. Anything else is refused and not requested.
 * @returns {string} the URL to POST, or '' when the endpoint is refused.
 */
function resolveEndpoint(endpoint) {
  if (endpoint === undefined || endpoint === null || endpoint === '') return ENDPOINT;
  const raw = String(endpoint).replace(CONTROL, '').trim();
  if (!raw || raw.length > MAX_TEXT) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  const hostname = url.hostname.replace(/\.+$/, '').toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port !== '' || !ENDPOINT_HOSTS.has(hostname)) return '';
  url.hostname = hostname;
  url.hash = '';
  return url.href;
}

/**
 * One JSON POST. 200 and 202 are ok. Fetch failures return reason `network` and are not rethrown.
 * A fetch that ignores the abort signal is raced against 10s (`timeoutMs` for tests) and also returns `network`.
 * At most one attempt per site host and endpoint host per 60s (`state` map, `now` clock); a stamp in the future is no hold. The throttle is stamped before the call, and failures also wait.
 * A skipped attempt does not call fetchFn.
 * `dropped` is how many input URLs were left out of the body. `sent` is 0 when nothing was posted.
 * A bad host, key, URL list or endpoint, and a null argument, return `{ ok: false, reason }` and do not throw.
 */
export async function pingIndexNow(input) {
  try {
    const options = input && typeof input === 'object' ? input : {};
    let prepared;
    try {
      prepared = prepare({ host: options.host, key: options.key, urls: options.urls });
    } catch (error) {
      return { ok: false, status: null, sent: 0, dropped: 0, reason: (error && error.code) || 'bad_host' };
    }
    const target = resolveEndpoint(options.endpoint);
    if (!target) {
      return { ok: false, status: null, sent: 0, dropped: prepared.dropped, reason: 'bad_endpoint' };
    }
    const at = clockMs(options.now);
    // One hold per site host and endpoint host: a ping to one search host does not hold a ping to another.
    const holdKey = `${prepared.payload.host}|${new URL(target).hostname}`;
    const last = readStamp(options.state, holdKey);
    // A stamp ahead of the clock (the clock was stepped back) is not a hold: only a past stamp inside the window holds.
    if (typeof last === 'number' && at - last >= 0 && at - last < THROTTLE_MS) {
      return { ok: false, status: null, sent: 0, dropped: prepared.dropped, reason: 'throttled' };
    }
    if (typeof options.fetchFn !== 'function') {
      return { ok: false, status: null, sent: 0, dropped: prepared.dropped, reason: 'network' };
    }
    // The throttle is stamped before the call, and failures also wait.
    writeStamp(options.state, holdKey, at);
    const controller = new AbortController();
    const limit = resolveTimeout(options.timeoutMs);
    let timer;
    // Referenced on purpose. An unref'd timer does not fire when nothing else is waiting, so this race would never settle.
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), limit);
    });
    const call = Promise.resolve()
      .then(() => options.fetchFn(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(prepared.payload),
        signal: controller.signal,
      }))
      .then((res) => ({ res }))
      .catch(() => ({ res: undefined }));
    try {
      const winner = await Promise.race([call, timedOut]);
      if (winner === TIMED_OUT) {
        return { ok: false, status: null, sent: prepared.sent, dropped: prepared.dropped, reason: 'network' };
      }
      const status = Number(winner.res?.status);
      if (!Number.isInteger(status)) {
        return { ok: false, status: null, sent: prepared.sent, dropped: prepared.dropped, reason: 'network' };
      }
      if (status === 200 || status === 202) {
        return { ok: true, status, sent: prepared.sent, dropped: prepared.dropped, reason: null };
      }
      return {
        ok: false,
        status,
        sent: prepared.sent,
        dropped: prepared.dropped,
        reason: STATUS_REASONS[status] || 'unexpected_status',
      };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  } catch {
    return { ok: false, status: null, sent: 0, dropped: 0, reason: 'bad_host' };
  }
}
