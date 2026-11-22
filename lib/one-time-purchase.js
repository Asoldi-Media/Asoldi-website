// One-time purchase: the price rule, the term after handover, and the handover checklist.
// The switch is off unless oneTimePurchase.enabled is true and the switch is not paused.
// With it off, offers keep today's price and a request is never marked needsQuote.
import { createRequire } from 'node:module';
import { deriveStage } from './delivery-state.js';
import { buildExportPackage, EXPORT_MANIFEST_KIND } from './export-package.js';

const require = createRequire(import.meta.url);

// Same Europe/Oslo calendar day the change-request quota uses. Kept here so this module does not
// import the change-request store: that store imports this module.
const OSLO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' });

function osloDayOf(iso) {
  const raw = String(iso ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return '';
  return OSLO_DAY.format(new Date(ms));
}

/** Code defaults used while the switch is off, and when a stored number is out of range. */
export const ONE_TIME_CODE_DEFAULTS = Object.freeze({ multiplier: 9, minExMva: 0, months: 6 });

/**
 * True only when the switch is enabled and not paused. A pause, or anything other than enabled true, is off.
 * @param {object | null | undefined} settings
 */
export function oneTimeSwitchOn(settings) {
  const node = settings?.oneTimePurchase;
  return Boolean(node) && node.enabled === true && node.paused === null;
}

function numberIn(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
}

/**
 * The price rule. Off: the code defaults, source `code-default`. On: settings.pricing, source `settings`.
 * A multiplier outside 1..36, a negative minimum, or months outside 1..24 fall back to the code default.
 * @param {object | null | undefined} settings
 */
export function oneTimeRuleFrom(settings) {
  if (!oneTimeSwitchOn(settings)) return { ...ONE_TIME_CODE_DEFAULTS, source: 'code-default' };
  const pricing = settings?.pricing || {};
  const multiplier = numberIn(pricing.oneTimeMultiplier, 1, 36);
  const months = numberIn(pricing.oneTimeMonths, 1, 24);
  const minRaw = Number(pricing.oneTimeMinExMva);
  const minExMva = Number.isFinite(minRaw) && minRaw >= 0 ? minRaw : 0;
  return {
    multiplier: multiplier ?? ONE_TIME_CODE_DEFAULTS.multiplier,
    minExMva,
    months: months ?? ONE_TIME_CODE_DEFAULTS.months,
    source: 'settings',
  };
}

/**
 * The live rule when the switch is on, otherwise null. With no argument the settings file is read
 * inside the call (a missing or unreadable file is null, the same as the switch being off).
 * @param {object | null | undefined} [settings]
 */
export function activeOneTimeRule(settings = undefined) {
  let resolved = settings;
  if (resolved === undefined) {
    try {
      resolved = require('../data/automation-settings.js').getAutomationSettings();
    } catch {
      return null;
    }
  }
  try {
    if (!oneTimeSwitchOn(resolved)) return null;
    return oneTimeRuleFrom(resolved);
  } catch {
    return null;
  }
}

/**
 * One-time price in øre. The minimum applies to the whole price (monthly × multiplier, plus setup and capped fees).
 * `belowMinimum` is true when the raw sum is under that minimum by at least one øre.
 * @param {{ monthlyExMva: number, setupExMva?: number, cappedExMva?: number, rule: { multiplier: number, minExMva: number } }} args
 */
export function oneTimePriceOre({ monthlyExMva, setupExMva = 0, cappedExMva = 0, rule }) {
  const raw = Math.round(monthlyExMva * rule.multiplier * 100) + Math.round((setupExMva + cappedExMva) * 100);
  const minOre = Math.round(rule.minExMva * 100);
  return { ore: Math.max(raw, minOre), belowMinimum: raw < minOre };
}

/**
 * The same price in whole kroner, which is what an offer stores.
 * @param {{ monthlyExMva: number, setupExMva?: number, cappedExMva?: number, rule: { multiplier: number, minExMva: number } }} args
 */
export function oneTimePriceExMva(args) {
  const { ore, belowMinimum } = oneTimePriceOre(args);
  // Round up when the minimum applies, so a minimum with øre never stores a price below it.
  return belowMinimum ? Math.ceil(ore / 100) : Math.round(ore / 100);
}

/**
 * The snapshot stored on the offer so a later settings change cannot reprice it.
 * @param {{ multiplier: number, minExMva: number, source: string }} rule
 */
export function oneTimePricingSnapshot(rule) {
  return {
    oneTimeMultiplier: rule.multiplier,
    oneTimeMinExMva: rule.minExMva,
    source: rule.source,
  };
}

/**
 * Price in whole kroner from the snapshot stored on the offer or package. Null when that snapshot
 * cannot be read. Live settings are not consulted.
 * @param {object | null | undefined} offerOrPackage
 * @param {{ monthlyExMva?: number, setupExMva?: number, cappedExMva?: number }} amounts
 */
export function priceFromSnapshot(offerOrPackage, { monthlyExMva = 0, setupExMva = 0, cappedExMva = 0 } = {}) {
  const pricing = offerOrPackage?.pricing;
  if (!pricing || typeof pricing !== 'object') return null;
  const multiplier = Number(pricing.oneTimeMultiplier);
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 36) return null;
  let minExMva = 0;
  if (Object.prototype.hasOwnProperty.call(pricing, 'oneTimeMinExMva') && pricing.oneTimeMinExMva != null) {
    minExMva = Number(pricing.oneTimeMinExMva);
    if (!Number.isFinite(minExMva) || minExMva < 0) return null;
  }
  if (!Number.isFinite(Number(monthlyExMva))) return null;
  return oneTimePriceExMva({
    monthlyExMva: Number(monthlyExMva),
    setupExMva: Number(setupExMva) || 0,
    cappedExMva: Number(cappedExMva) || 0,
    rule: { multiplier, minExMva },
  });
}

/**
 * Where a one-time client is in the unlimited-changes term. Monthly billing is `monthly`.
 * `untilDay` is the Oslo day the unlimited term runs through, or '' when there is none.
 * @param {object | null | undefined} client
 * @param {string} atIso
 */
export function changeTermState(client, atIso) {
  const plan = client?.sitePlan;
  const until = String(plan?.serviceTerms?.unlimited?.until || '');
  const untilDay = /^\d{4}-\d{2}-\d{2}/.test(until) ? until.slice(0, 10) : '';
  if (plan?.billing !== 'once') return { state: 'monthly', untilDay };
  if (!client?.delivery?.events?.handover?.completedAt) return { state: 'before-handover', untilDay };
  const day = osloDayOf(atIso);
  if (untilDay && day && day <= untilDay) return { state: 'unlimited', untilDay };
  // A handed-over one-time client with no recorded term end has no unlimited term left: a request needs a quote.
  return { state: 'needs_quote', untilDay };
}

function checklistStage(client, billing, completedAt) {
  if (billing === 'once' && completedAt) return 'handed_over';
  const derived = deriveStage(client);
  return derived?.stage || client?.delivery?.stage || '';
}

function exportInfo(manifest) {
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  if (!manifest || manifest.kind !== EXPORT_MANIFEST_KIND || !files.length) return null;
  return { kind: manifest.kind, version: manifest.version, files: files.length, file: 'manifest.json' };
}

/**
 * The handover checklist for a one-time client. A monthly client has no checklist.
 * `stage` is `handed_over` once a one-time handover is marked complete; otherwise it is the client's delivery stage.
 * @param {object | null | undefined} client
 * @param {{ manifest?: object | null }} [options]
 */
export function handoverChecklist(client, { manifest = null } = {}) {
  const billing = client?.sitePlan?.billing === 'once' ? 'once' : 'month';
  const handover = client?.delivery?.events?.handover || {};
  const stage = checklistStage(client, billing, handover.completedAt);
  if (billing === 'month') return { billing: 'month', items: [], exportPackage: null, complete: false, stage };
  const at = (value) => {
    const text = String(value || '').trim();
    return text || null;
  };
  const items = [
    { key: 'export-package', label: 'Eksportpakke', done: Boolean(at(handover.exportedAt)), at: at(handover.exportedAt) },
    { key: 'repo-transfer', label: 'Repo overført', done: Boolean(String(handover.repoTransferredTo || '').trim()), at: null },
    { key: 'dns-instructions', label: 'DNS-instruksjoner', done: Boolean(at(handover.dnsInstructionsSentAt)), at: at(handover.dnsInstructionsSentAt) },
    { key: 'handover-complete', label: 'Overlevering fullført', done: Boolean(at(handover.completedAt)), at: at(handover.completedAt) },
  ];
  return {
    billing: 'once',
    items,
    exportPackage: exportInfo(manifest),
    complete: items.every((item) => item.done),
    stage,
  };
}

/**
 * One client's export package. Records that belong to another client are left out by the package builder.
 * @param {object | null | undefined} client
 * @param {{ site?: object[], cms?: object, media?: object[], now?: string | number | Date }} input
 */
export function buildHandoverExport(client, { site, cms, media, now } = {}) {
  return buildExportPackage({ clientId: client?.id, site, cms, media, now });
}
