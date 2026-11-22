// The claims check route for client CMS sites. Registered through lib/routes/optional-routes.js.
//
//   POST /api/hub/claims/check
//   body { fields: { title, description, category, text, ... }, statements: [string], productFacts: {} }
//
// A client CMS asks before it publishes a regulated product or post. The check is the deterministic
// lexicon check (lib/seo-ops/claims): a regulated substance or a disease or treatment phrase in any
// field is refused with the term and the field listed; each statement must match the authorised-claims
// register word for word (matchAuthorisedClaim) and the product facts must meet its condition of use.
// No model is called, so no client text leaves the hub and nothing costs money.
//
// While the claimsCheck switch is off (the default) or paused the route answers 404 { code: 'disabled' }
// before any credential check. Otherwise it needs the site key and the site credential (401 without).
// At most 300 checks a day per site (UTC day), then 429 { code: 'rate_limited' }; the count lives in
// a small file under the data dir, shared by all hub processes and restarts. A 404, 401 or 429 does
// not change that file (a 400 is counted). Nothing about the request body is stored or logged. The
// answer is never cached.
//   200 { ok, mode, reasons: [{ code, detail, field? }], claims: [{ statement, status, claimId? }] }
import { join } from 'node:path';
import * as hubData from '../../data/hub.js';
import { getAutomationSettings } from '../../data/automation-settings.js';
import { getPersistentDataDir } from '../../data/storage-path.js';
import { conditionsMet, findRegulatedTerms, matchAuthorisedClaim } from '../seo-ops/claims/index.js';
import { requireSiteCredential } from '../site-credentials.js';
import { createDailySiteLimit } from './daily-site-limit.js';

export const CLAIMS_CHECK_DAILY_LIMIT = 300;
const MAX_FIELD_CHARS = 20_000;
const MAX_FIELDS = 20;
const MAX_STATEMENTS = 20;
const MAX_STATEMENT_CHARS = 500;

function claimsSwitch(settings) {
  const node = settings?.claimsCheck;
  if (!node || node.enabled !== true || (node.paused && typeof node.paused === 'object')) return null;
  return { mode: node.mode === 'auto' ? 'auto' : 'shadow' };
}

function readSettings(getSettings) {
  try {
    return getSettings();
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Pure check: { ok, reasons, claims } for the body, or null when the body is malformed. */
export function checkClaimsBody(body) {
  if (!isPlainObject(body)) return null;
  if (body.fields !== undefined && !isPlainObject(body.fields)) return null;
  if (body.statements !== undefined && !Array.isArray(body.statements)) return null;
  if (body.productFacts !== undefined && !isPlainObject(body.productFacts)) return null;
  if (body.fields === undefined && body.statements === undefined) return null;
  const fields = body.fields === undefined ? {} : body.fields;
  const statements = body.statements === undefined ? [] : body.statements;
  const names = Object.keys(fields);
  if (names.length > MAX_FIELDS || statements.length > MAX_STATEMENTS) return null;
  const reasons = [];
  for (const name of names) {
    const value = fields[name];
    if (typeof value !== 'string' || value.length > MAX_FIELD_CHARS) return null;
    const seen = new Set();
    for (const hit of findRegulatedTerms(value, { healthContext: true })) {
      if (seen.has(hit.term)) continue;
      seen.add(hit.term);
      reasons.push({ code: hit.kind === 'substance' ? 'regulated-substance' : 'disease-claim', detail: hit.term, field: name.slice(0, 40) });
    }
  }
  const claims = [];
  const facts = body.productFacts === undefined ? {} : body.productFacts;
  for (const statement of statements) {
    if (typeof statement !== 'string' || !statement.trim() || statement.length > MAX_STATEMENT_CHARS) return null;
    const match = matchAuthorisedClaim(statement);
    if (!match) {
      claims.push({ statement, status: 'unauthorised' });
      reasons.push({ code: 'unauthorised-claim', detail: statement });
      continue;
    }
    const condition = conditionsMet(match.claim, facts);
    claims.push({ statement, status: condition.ok ? 'authorised' : 'condition-unmet', claimId: match.claim.id });
    if (!condition.ok) reasons.push({ code: 'condition-unmet', detail: `${match.claim.id}: needs ${condition.unmet.join(', ')}` });
  }
  return { ok: reasons.length === 0, reasons, claims };
}

export function register(app, { getSiteByKey = (key) => hubData.getSiteByKey(key), settings = getAutomationSettings, credentialAuth = null, now = () => Date.now(), limit = null } = {}) {
  const auth = credentialAuth || requireSiteCredential({ getSiteByKey, policy: 'always' });
  const daily = limit || createDailySiteLimit({
    perDay: CLAIMS_CHECK_DAILY_LIMIT,
    now,
    file: join(getPersistentDataDir(), 'daily-limits', 'claims-check.json'),
  });
  const gate = (req, res, next) => {
    if (!claimsSwitch(readSettings(settings))) return res.status(404).json({ code: 'disabled' });
    return next();
  };
  const siteLimit = (req, res, next) => {
    const siteId = String(req.siteAuth?.site?.id || '');
    if (!siteId) return res.status(401).json({ message: 'Unknown site.' });
    const verdict = daily.take(siteId);
    if (!verdict.ok) {
      res.set('Retry-After', String(verdict.retryAfter));
      return res.status(429).json({ ok: false, code: 'rate_limited' });
    }
    return next();
  };
  app.post('/api/hub/claims/check', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, gate, auth, siteLimit, (req, res) => {
    const state = claimsSwitch(readSettings(settings));
    if (!state) return res.status(404).json({ code: 'disabled' });
    const result = checkClaimsBody(req.body);
    res.set('Cache-Control', 'no-store');
    if (!result) return res.status(400).json({ ok: false, code: 'bad_request' });
    return res.json({ ...result, mode: state.mode });
  });
}
