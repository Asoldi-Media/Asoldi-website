import { randomBytes } from 'crypto';
import {
  analyticsAccessFor,
  buildAnalyticsDashboard,
  ensureMapsRanking,
  findHubSiteForProfile,
  findProfileForSiteKey,
  ingestHubTraffic,
  ingestHubCommerce,
} from './client-analytics-service.js';
import {
  clearGoogleBusinessConnection,
  getGoogleBusinessConnection,
  publicGbpStatus,
} from '../data/client-analytics.js';
import {
  createGoogleBusinessAuthUrl,
  exchangeGoogleBusinessCode,
  isGoogleBusinessConfigured,
  renderGoogleBusinessOAuthResultHtml,
  resolveGoogleBusinessRedirectUri,
  selectGoogleBusinessLocation,
} from './google-business.js';
import { mapsSpendSummary } from './dataforseo-maps.js';
import { publicClientAddress } from './client-address.js';
import { legacyKeyOnlySite, siteCredentialRefusal, siteCredentialState } from './site-credentials.js';
import { createSiteRequestLimits, normalizeTrafficEvents, sanitizeCommercePayload } from './site-public-guards.js';

// The site key is public (it is in each site's form HTML). Collect and commerce calls are treated as
// anonymous: bounded payloads and limits per site and address (an IPv6 /64 counts as one address).
// A valid site credential (the site's own server, which passes on many visitors) is limited per site
// only, in a bucket of its own that calls without the credential cannot use up.
const collectLimits = createSiteRequestLimits({ windowMs: 60_000, perSiteAddress: 120, perSite: 1200, perSiteCredential: 1200 });
const commerceLimits = createSiteRequestLimits({ windowMs: 60_000, perSiteAddress: 20, perSite: 60, perSiteCredential: 60 });

/** Tests only. */
export function resetHubAnalyticsLimitsForTests() {
  collectLimits.reset();
  commerceLimits.reset();
}

function limited(res, verdict) {
  res.set('Retry-After', String(verdict.retryAfterSec));
  return res.status(429).json({ message: 'Too many requests.' });
}

const oauthStates = new Map();

function compact(value = '') {
  return String(value ?? '').trim();
}

function putState(payload) {
  const state = randomBytes(16).toString('hex');
  oauthStates.set(state, { ...payload, at: Date.now() });
  return state;
}

function takeState(state) {
  const key = compact(state);
  const row = oauthStates.get(key);
  oauthStates.delete(key);
  if (!row) return null;
  if (Date.now() - row.at > 15 * 60 * 1000) return null;
  return row;
}

/**
 * runMapsRanking (tests): the paid maps refresh, ensureMapsRanking unless given. Every route that can
 * start one uses it, so a test can count the refreshes without a provider call.
 */
export function mountClientAnalyticsRoutes(app, { clientAuth, loadClientUser, clientPortal, runMapsRanking = ensureMapsRanking }) {
  app.get('/api/client/analytics', clientAuth, async (req, res) => {
    const user = await loadClientUser(req, res);
    if (!user) return;
    const session = clientPortal.presentClientSession(user);
    const profile = session.profile;
    const hubSite = findHubSiteForProfile(profile);
    const access = analyticsAccessFor(profile, hubSite);
    if (!access.allowed) {
      return res.status(403).json({
        message: 'Analyse er inkludert fra SEO-nivå (tier 2).',
        access,
      });
    }
    try {
      const dashboard = await buildAnalyticsDashboard({
        profile,
        hubSite,
        range: compact(req.query.range) || '30d',
        from: compact(req.query.from),
        to: compact(req.query.to),
        includeMapsRun: req.query.refresh === '1',
        runMapsRanking,
      });
      return res.json(dashboard);
    } catch (error) {
      return res.status(500).json({ message: error.message || 'Kunne ikke laste analyse.' });
    }
  });

  app.post('/api/client/analytics/maps/refresh', clientAuth, async (req, res) => {
    const user = await loadClientUser(req, res);
    if (!user) return;
    const session = clientPortal.presentClientSession(user);
    const hubSite = findHubSiteForProfile(session.profile);
    const access = analyticsAccessFor(session.profile, hubSite);
    if (!access.allowed) return res.status(403).json({ message: 'Analyse er ikke inkludert i planen.' });
    try {
      const record = await runMapsRanking(session.profile, hubSite, { force: true });
      return res.json({ ok: true, record });
    } catch (error) {
      return res.status(500).json({ message: error.message || 'Kunne ikke oppdatere Maps-rangering.' });
    }
  });

  app.get('/api/client/google-business/status', clientAuth, async (req, res) => {
    const user = await loadClientUser(req, res);
    if (!user) return;
    const session = clientPortal.presentClientSession(user);
    const businessId = compact(session.activeBusinessId || session.profile?.businessId);
    return res.json({
      configured: isGoogleBusinessConfigured(),
      ...publicGbpStatus(getGoogleBusinessConnection(businessId)),
    });
  });

  app.get('/api/client/google-business/connect', clientAuth, async (req, res) => {
    const user = await loadClientUser(req, res);
    if (!user) return;
    if (!isGoogleBusinessConfigured()) {
      return res.status(503).json({ message: 'Google Business Profile er ikke konfigurert hos Asoldi ennå.' });
    }
    const session = clientPortal.presentClientSession(user);
    const businessId = compact(session.activeBusinessId || session.profile?.businessId);
    const redirectUri = resolveGoogleBusinessRedirectUri(req);
    const state = putState({ businessId, userId: user.id });
    const authUrl = createGoogleBusinessAuthUrl(state, redirectUri);
    if (req.query.redirect === '1') return res.redirect(authUrl);
    return res.json({ authUrl });
  });

  app.get('/api/client/google-business/callback', async (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const oauthError = compact(req.query.error);
    if (oauthError) {
      return res.status(400).send(renderGoogleBusinessOAuthResultHtml({
        ok: false,
        error: oauthError === 'access_denied' ? 'Du avbrøt Google-tilkoblingen.' : `Google returnerte feil: ${oauthError}`,
      }));
    }
    const row = takeState(req.query.state);
    if (!row?.businessId) {
      return res.status(400).send(renderGoogleBusinessOAuthResultHtml({
        ok: false,
        error: 'Ugyldig eller utløpt tilkobling. Prøv igjen.',
      }));
    }
    try {
      const saved = await exchangeGoogleBusinessCode(
        compact(req.query.code),
        resolveGoogleBusinessRedirectUri(req),
        row.businessId
      );
      return res.send(renderGoogleBusinessOAuthResultHtml({
        ok: true,
        googleEmail: saved?.googleEmail,
        locationTitle: saved?.locationTitle,
      }));
    } catch (error) {
      return res.status(500).send(renderGoogleBusinessOAuthResultHtml({
        ok: false,
        error: error.message || 'Google Business-tilkoblingen feilet.',
      }));
    }
  });

  app.post('/api/client/google-business/location', clientAuth, async (req, res) => {
    const user = await loadClientUser(req, res);
    if (!user) return;
    const session = clientPortal.presentClientSession(user);
    const businessId = compact(session.activeBusinessId || session.profile?.businessId);
    try {
      const saved = await selectGoogleBusinessLocation(businessId, compact(req.body?.locationName));
      return res.json(publicGbpStatus(saved));
    } catch (error) {
      return res.status(400).json({ message: error.message || 'Kunne ikke lagre lokasjon.' });
    }
  });

  app.post('/api/client/google-business/disconnect', clientAuth, async (req, res) => {
    const user = await loadClientUser(req, res);
    if (!user) return;
    const session = clientPortal.presentClientSession(user);
    const businessId = compact(session.activeBusinessId || session.profile?.businessId);
    clearGoogleBusinessConnection(businessId);
    return res.json({ connected: false });
  });

  app.get('/api/hub/analytics', (req, res) => {
    const siteKey = compact(req.get('x-site-key') || req.query.site_key || req.get('x-cms-site-key'));
    if (!siteKey) return res.status(400).json({ message: 'site_key required' });
    const { site, profile } = findProfileForSiteKey(siteKey);
    if (!site) return res.status(404).json({ message: 'Site not found' });
    // Client business data: the site credential is required, except for a site that has never
    // enrolled and whose trusted CMS version is 2.0.0 up to 2.2.1 (those call this with the site key
    // alone). A paid maps refresh runs only for a call with a valid credential; other calls get the
    // stored ranking and mapsRefreshSkipped.
    const credential = siteCredentialState(req, site, { res });
    if (credential !== 'valid' && !(credential === 'not-enrolled' && legacyKeyOnlySite(site))) {
      const refusal = siteCredentialRefusal(credential);
      return res.status(refusal.status).json(refusal.body);
    }
    const refresh = req.query.refresh === '1';
    const access = analyticsAccessFor(profile || {}, site);
    if (!access.allowed) return res.status(403).json({ message: 'Analytics is not enabled for this plan.', access });
    buildAnalyticsDashboard({
      profile: profile || { businessName: site.name, clientDataBank: { generalInfo: { websiteUrl: site.domain, companyName: site.name } } },
      hubSite: site,
      range: compact(req.query.range) || '30d',
      from: compact(req.query.from),
      to: compact(req.query.to),
      includeMapsRun: refresh && credential === 'valid',
      runMapsRanking,
    })
      .then((dashboard) => res.json(refresh && credential !== 'valid' ? { ...dashboard, mapsRefreshSkipped: 'site-credential-required' } : dashboard))
      .catch((error) => res.status(500).json({ message: error.message || 'Analytics failed.' }));
  });

  app.post('/api/hub/analytics/collect', (req, res) => {
    const siteKey = compact(req.body?.site_key || req.query.site_key || req.get('x-site-key'));
    if (!siteKey) return res.status(400).json({ message: 'site_key required' });
    const site = findProfileForSiteKey(siteKey).site;
    if (!site) return res.status(404).json({ message: 'Site not found' });
    const credential = siteCredentialState(req, site, { res });
    const verdict = collectLimits.take({ siteId: site.id, address: publicClientAddress(req), credentialValid: credential === 'valid' });
    if (!verdict.ok) return limited(res, verdict);
    if (req.body?.events !== undefined && !Array.isArray(req.body.events)) return res.status(400).json({ message: 'events must be a list' });
    const events = normalizeTrafficEvents(req.body?.events || []);
    const accepted = events.length ? ingestHubTraffic(siteKey, events) : 0;
    return res.json({ ok: true, accepted });
  });

  // The shop summary of a client CMS. Only the site's own server sends it (from its admin analytics
  // page), never a browser, so it needs the site credential, like the dashboard: except for a site
  // that has never enrolled and whose trusted CMS version is 2.0.0 up to 2.2.1 (those send it with the
  // site key alone).
  app.post('/api/hub/analytics/commerce', (req, res) => {
    const siteKey = compact(req.body?.site_key || req.query.site_key || req.get('x-site-key'));
    if (!siteKey) return res.status(400).json({ message: 'site_key required' });
    const site = findProfileForSiteKey(siteKey).site;
    if (!site) return res.status(404).json({ message: 'Site not found' });
    const credential = siteCredentialState(req, site, { res });
    if (credential !== 'valid' && !(credential === 'not-enrolled' && legacyKeyOnlySite(site))) {
      const refusal = siteCredentialRefusal(credential);
      return res.status(refusal.status).json(refusal.body);
    }
    const verdict = commerceLimits.take({ siteId: site.id, address: publicClientAddress(req), credentialValid: credential === 'valid' });
    if (!verdict.ok) return limited(res, verdict);
    const checked = sanitizeCommercePayload(req.body);
    if (!checked.ok) return res.status(checked.reason === 'too-large' ? 413 : 400).json({ message: 'The commerce summary was not accepted.', code: checked.reason });
    ingestHubCommerce(siteKey, checked.payload);
    return res.json({ ok: true });
  });

  // Asoldi's own maps budget: only for a site's server with a valid credential.
  app.get('/api/hub/analytics/spend', (req, res) => {
    const siteKey = compact(req.get('x-site-key') || req.query.site_key);
    if (!siteKey) return res.status(400).json({ message: 'site_key required' });
    const site = findProfileForSiteKey(siteKey).site;
    if (!site) return res.status(404).json({ message: 'Site not found' });
    const credential = siteCredentialState(req, site, { res });
    if (credential !== 'valid') {
      const refusal = siteCredentialRefusal(credential);
      return res.status(refusal.status).json(refusal.body);
    }
    return res.json(mapsSpendSummary());
  });
}
