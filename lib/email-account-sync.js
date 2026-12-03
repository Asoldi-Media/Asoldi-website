/**
 * Hourly Brevo account sync. The plan type sets brevo.planTier (unknown stays unknown, so
 * campaigns stay off). A paid Starter plan switches the quota to monthly and takes the plan's
 * send credits as the monthly limit. The terms date is not read from Brevo: when it is still
 * empty it is filled once from BREVO_TERMS_RECORDED_AT, the date in docs/email-brevo-terms.md.
 *
 * The loop does nothing in safe mode and nothing while the e-mail platform is off.
 */
import { readEmailSettings, saveEmailSettings } from '../data/email-store.js';
import { getBrevoAccount } from './brevo.js';
import { reconcileWithBrevo } from './email-quota.js';
import { emailPlatformEnabled } from './email-site-auth.js';
import { isSafeModeActive } from './safe-mode.js';

/** The date the owner recorded the Brevo terms decision. Pinned to docs/email-brevo-terms.md. */
export const BREVO_TERMS_RECORDED_AT = '2026-10-23';

// These names are a guess until the real account shape is seen (OP-06 read-only shape check); a type
// that is not listed stays unknown and fails closed.
const TIER_BY_TYPE = Object.freeze([
  ['free', 'free'],
  ['lite', 'starter'],
  ['starter', 'starter'],
  ['premium', 'business'],
  ['business', 'business'],
  ['enterprise', 'enterprise'],
]);

/**
 * { tier, credits } from a GET /v3/account body (or getBrevoAccount's plan list).
 * An unmapped type stays 'unknown' so campaignsPlanAllows answers plan_unknown.
 */
export function planTierFromAccount(account) {
  const plans = Array.isArray(account?.plan) ? account.plan : [];
  const emailPlans = plans.filter((row) => row && (row.creditsType === 'sendLimit' || row.creditsType === undefined || row.creditsType === ''));
  for (const row of emailPlans) {
    const type = String(row.type || '').trim().toLowerCase();
    const mapped = TIER_BY_TYPE.find(([name]) => name === type);
    if (!mapped) continue;
    const credits = Number(row.credits);
    return { tier: mapped[1], credits: Number.isFinite(credits) ? credits : null, type };
  }
  return { tier: 'unknown', credits: null, type: '' };
}

/**
 * Writes plan tier, and for a paid plan the monthly quota, then reconciles today's ledger
 * with Brevo's remaining credits. termsConfirmedAt is written only when it is still empty.
 */
export async function syncBrevoAccount({
  account = null,
  getAccount = getBrevoAccount,
  settings = null,
  save = saveEmailSettings,
  reconcile = reconcileWithBrevo,
  now = Date.now(),
} = {}) {
  const raw = account || await getAccount();
  const { tier, credits } = planTierFromAccount(raw);
  const current = settings || readEmailSettings();
  const brevo = { planTier: tier, lastAccountSyncAt: new Date(now).toISOString() };
  if (!String(current?.brevo?.termsConfirmedAt || '').trim() && BREVO_TERMS_RECORDED_AT) {
    brevo.termsConfirmedAt = BREVO_TERMS_RECORDED_AT;
  }
  const patch = { brevo };
  const paid = tier === 'starter' || tier === 'business' || tier === 'enterprise';
  if (paid) {
    patch.quota = { mode: 'monthly' };
    if (credits !== null) patch.quota.limit = Math.max(0, Math.floor(credits));
  }
  // A downgrade to the free plan must not keep the paid plan's monthly allowance. An unmapped
  // plan leaves the quota alone: it may be a type this table does not know yet (see OP-06).
  if (tier === 'free' && current?.quota?.mode === 'monthly') patch.quota = { mode: 'daily', limit: 300 };
  const saved = await save(patch);
  try {
    await reconcile(raw, { now });
  } catch (error) {
    console.warn('[email-account] quota reconcile failed:', error?.code || error?.message || error);
  }
  return saved;
}

/** One sync, or a no-op in safe mode and while the platform is off. */
export async function runEmailAccountSync(options = {}) {
  if (isSafeModeActive()) return { ran: false, reason: 'safe-mode' };
  if (!emailPlatformEnabled(options.settings || readEmailSettings())) return { ran: false, reason: 'disabled' };
  const saved = await syncBrevoAccount(options);
  return { ran: true, planTier: saved?.brevo?.planTier || '' };
}

/** Hourly. The tick itself refuses safe mode and a platform that is off. */
export function startEmailAccountSyncLoop({ firstDelayMs = 60_000, everyMs = 60 * 60_000, run = runEmailAccountSync, logger = console } = {}) {
  const tick = () => {
    Promise.resolve()
      .then(() => run())
      .catch((error) => logger?.error?.('[email-account] sync failed:', error?.code || error?.message || 'error'));
  };
  let interval = null;
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, everyMs);
    interval.unref?.();
  }, firstDelayMs);
  first.unref?.();
  return {
    stop() {
      clearTimeout(first);
      if (interval) clearInterval(interval);
      interval = null;
    },
  };
}
