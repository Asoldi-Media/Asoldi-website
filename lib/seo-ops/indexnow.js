/**
 * IndexNow key file and one submission ping.
 *
 * The helpers are pure. pingIndexNow POSTs only through the fetch function it is
 * given, and it never calls the network on its own. Nothing here runs at import.
 * A publish path decides whether to call it; this file does not.
 */
import { randomBytes } from 'node:crypto';
import { domainToASCII } from 'node:url';

const ENDPOINT = 'https://api.indexnow.org/indexnow';
const MAX_URLS = 10_000;
const MAX_URL_CHARS = 2048;
const MAX_TEXT = 200;
const THROTTLE_MS = 60_000;
const TIMEOUT_MS = 10_000;
const CONTROL = /[\u0000-\u001F\u007F]/g;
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
  if (url.protocol !== 'https:' || url.username || url.password || hostname !== host) return '';
  // The trailing dot is the same host. Drop the fragment: it is not a different page to submit.
  url.hostname = hostname;
  url.hash = '';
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
 * urlList is https, this host only, deduped, at most 10000, each URL at most 2048 chars.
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

function resolveEndpoint(endpoint) {
  if (endpoint === undefined || endpoint === null || endpoint === '') return ENDPOINT;
  const raw = String(endpoint).replace(CONTROL, '').trim();
  if (!raw || raw.length > MAX_TEXT) throw fail('bad_endpoint', 'Endpoint must be an https URL.');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw fail('bad_endpoint', 'Endpoint must be an https URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw fail('bad_endpoint', 'Endpoint must be an https URL.');
  return url.href;
}

/**
 * One JSON POST. 200 and 202 are ok. Fetch failures return reason `network` and are not rethrown.
 * At most one attempt per host per 60s (`state` map, `now` clock). A skipped attempt does not call fetchFn.
 * `dropped` is how many input URLs were left out of the body. `sent` is 0 when nothing was posted.
 */
export async function pingIndexNow({ host, key, urls, fetchFn, endpoint, now, state } = {}) {
  const prepared = prepare({ host, key, urls });
  const target = resolveEndpoint(endpoint);
  const at = clockMs(now);
  const last = readStamp(state, prepared.payload.host);
  if (typeof last === 'number' && at - last < THROTTLE_MS) {
    return { ok: false, status: null, sent: 0, dropped: prepared.dropped, reason: 'throttled' };
  }
  if (typeof fetchFn !== 'function') {
    return { ok: false, status: null, sent: 0, dropped: prepared.dropped, reason: 'network' };
  }
  writeStamp(state, prepared.payload.host, at);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchFn(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(prepared.payload),
      signal: controller.signal,
    });
    const status = Number(res?.status);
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
  } catch {
    return { ok: false, status: null, sent: prepared.sent, dropped: prepared.dropped, reason: 'network' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
