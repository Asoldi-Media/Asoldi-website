/**
 * Webhook credentials generated on the hub data disk, so rotation needs no
 * Hostinger env change.
 *
 * File: <dataDir>/secrets/webhooks.json (dir 0700, file 0600). The data dir
 * survives git deploys.
 *
 * Fireflies: the env values FIREFLIES_WEBHOOK_SECRET(S) and FIREFLIES_WEBHOOK_TOKEN
 * were published, so they are never trusted again. lib/fireflies-webhook.js
 * reads them only to recognise a request that uses them and reject it. The
 * trusted signing secret and URL token live here. Until the new secret is pasted
 * into the Fireflies dashboard, the 60-second pull ingest (Fireflies API key)
 * delivers every transcript.
 */
import { randomBytes } from 'crypto';
import { join } from 'path';
import { createJsonOnce, readJsonCached, writeJsonAtomic } from './atomic-json.js';
import { getPersistentDataDir } from './storage-path.js';

const FILE_NAME = 'webhooks.json';

let defaultDataDir = '';

export function webhookSecretsPath(dataDir) {
  if (!dataDir && !defaultDataDir) defaultDataDir = getPersistentDataDir();
  return join(dataDir || defaultDataDir, 'secrets', FILE_NAME);
}

function nowIso(now) {
  return new Date(typeof now === 'number' ? now : Date.now()).toISOString();
}

function newFirefliesCredentials(now) {
  return {
    // Fireflies signs the raw body with HMAC-SHA256 of this value (x-hub-signature).
    secret: randomBytes(32).toString('hex'),
    // Fallback for a webhook URL with ?token=…; can be switched off.
    token: randomBytes(24).toString('base64url'),
    acceptQueryToken: true,
    rotatedAt: nowIso(now),
    lastVerified: null,
  };
}

function validFireflies(row) {
  return Boolean(row && /^[0-9a-f]{64}$/.test(String(row.secret || '')) && String(row.token || '').length >= 24);
}

/**
 * Returns the trusted Fireflies credentials, generating them on first use.
 * Returns null only when the data dir cannot be written.
 */
export function ensureFirefliesWebhookSecrets({ dataDir, now } = {}) {
  const path = webhookSecretsPath(dataDir);
  let state = readJsonCached(path);
  if (state && validFireflies(state.fireflies)) return state.fireflies;
  try {
    if (!state) {
      state = createJsonOnce(path, { version: 1, fireflies: newFirefliesCredentials(now) });
      if (state && validFireflies(state.fireflies)) return state.fireflies;
    }
    // The file exists without a usable Fireflies entry (older layout, hand edit, truncated file).
    const next = { ...(state || {}), version: 1, fireflies: newFirefliesCredentials(now) };
    return writeJsonAtomic(path, next).fireflies;
  } catch (error) {
    console.warn(`[security] could not create ${FILE_NAME}: ${error?.code || error?.message || error}`);
    return null;
  }
}

/** New secret and token. The previous data values stop working at once. */
export function rotateFirefliesWebhookSecrets({ dataDir, now, by = 'admin' } = {}) {
  const path = webhookSecretsPath(dataDir);
  const state = readJsonCached(path) || {};
  const previous = state.fireflies || {};
  const fireflies = {
    ...newFirefliesCredentials(now),
    acceptQueryToken: previous.acceptQueryToken !== false,
    rotatedBy: String(by || 'admin').slice(0, 80),
  };
  return writeJsonAtomic(path, { ...state, version: 1, fireflies }).fireflies;
}

export function setFirefliesQueryTokenAccepted(enabled, { dataDir } = {}) {
  const current = ensureFirefliesWebhookSecrets({ dataDir });
  if (!current) return null;
  const path = webhookSecretsPath(dataDir);
  const state = readJsonCached(path) || {};
  return writeJsonAtomic(path, { ...state, fireflies: { ...current, acceptQueryToken: Boolean(enabled) } }).fireflies;
}

/** Stores which credential verified the last accepted webhook. Written only on success, at most once a minute. */
export function recordFirefliesWebhookVerified(via, { dataDir, now } = {}) {
  const path = webhookSecretsPath(dataDir);
  const state = readJsonCached(path);
  if (!state || !validFireflies(state.fireflies)) return;
  const at = nowIso(now);
  const previous = state.fireflies.lastVerified;
  if (previous?.via === via && Date.parse(previous.at) > Date.parse(at) - 60_000) return;
  try {
    writeJsonAtomic(path, { ...state, fireflies: { ...state.fireflies, lastVerified: { via: String(via || ''), at } } });
  } catch (error) {
    console.warn(`[security] could not record webhook verification: ${error?.code || error?.message || error}`);
  }
}

/** Status without any secret value. */
export function firefliesWebhookSecretStatus({ dataDir } = {}) {
  const row = ensureFirefliesWebhookSecrets({ dataDir });
  return {
    stored: Boolean(row),
    file: `secrets/${FILE_NAME}`,
    rotatedAt: row?.rotatedAt || null,
    acceptQueryToken: row ? row.acceptQueryToken !== false : false,
    lastVerified: row?.lastVerified || null,
  };
}
