import { readFileSync, existsSync } from 'fs';
import { createHash } from 'crypto';
import { getDataFilePath, ensurePersistentDataDir, writeDataJson } from './storage-path.js';
import {
  CUSTOM_TIER_ID,
  expandServices,
  normalizeOneTimeAddOns,
  tierById,
} from '../lib/website-tiers.js';
import { normalizeDueDate } from '../lib/website-due.js';
import { normalizeOfferMeetingIds } from '../lib/offer-meetings.js';
import { normalizeContractLanguage } from '../lib/offer-contract-copy.js';
import {
  carryFutureKeys,
  FUTURE_OFFER_ALTERNATIVE_KEYS,
  FUTURE_OFFER_KEYS,
  FUTURE_OFFER_PRODUCT_KEYS,
  withoutKeys,
} from './normalize-ext.js';
import { legalCatalogEnabled } from '../lib/legal/switch.js';
import { offerSendStamp } from '../lib/legal/binding.js';

/**
 * Offer (tilbud) drafts: the offer email + product blocks + contract summary for one sales client.
 *
 * Lifecycle: draft -> (review-requested -> verified) -> sent
 *  - Tier 1-3 offers without "kjør via admin først" go draft -> sent directly.
 *  - Custom tier, or when the rep asks for review, must pass through admin verification.
 */

const OFFERS_PATH = getDataFilePath('sales-offers.json');

export const OFFER_STATUSES = ['draft', 'review-requested', 'verified', 'sent'];
const MAX_HISTORY = 60;
const MAX_HTML_LENGTH = 600_000;
const MAX_INTENT_TEXT = 2000;

function nowIso() {
  return new Date().toISOString();
}

function makeId() {
  return `offer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeText(value = '') {
  return String(value ?? '').trim();
}

function sanitizeList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => sanitizeText(item)).filter(Boolean);
}

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readOffersFile() {
  ensurePersistentDataDir();
  if (!existsSync(OFFERS_PATH)) return [];
  try {
    const parsed = JSON.parse(readFileSync(OFFERS_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

let offersRevision = 0;

export function offersDataRevision() {
  return offersRevision;
}

/** Call after sales-offers.json was replaced outside writeOffersFile (snapshot restore). */
export function noteOffersStoreReplaced() {
  offersRevision += 1;
  return offersRevision;
}

function writeOffersFile(list) {
  offersRevision += 1;
  ensurePersistentDataDir();
  writeDataJson(OFFERS_PATH, list);
}

export function normalizeOfferStatus(value = '') {
  const status = sanitizeText(value);
  return OFFER_STATUSES.includes(status) ? status : 'draft';
}

export function normalizeOfferTierId(value = '') {
  const id = sanitizeText(value);
  if (!id) return '';
  if (id === CUSTOM_TIER_ID) return CUSTOM_TIER_ID;
  return tierById(id) ? id : '';
}

// ---------------------------------------------------------------- plan and pricing (offer plan)

const PLAN_CATALOG_TYPES = ['menu', 'tiers', 'normal'];
const MAX_PLAN_PAGES = 500;

/**
 * An offer alternative's machine-readable plan, or null when `raw` is not one. Services are the
 * shared vocabulary's ids (aliases resolved, implied services added); a plan must name at least
 * one service and a known tier id (or custom).
 */
export function normalizeOfferPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const tierId = normalizeOfferTierId(raw.tierId);
  const services = expandServices(Array.isArray(raw.services) ? raw.services : []);
  if (!tierId || !services.length) return null;
  const pages = Math.round(toNumber(raw.pages, 0));
  const catalogType = PLAN_CATALOG_TYPES.includes(sanitizeText(raw.catalogType)) ? sanitizeText(raw.catalogType) : null;
  return {
    tierId,
    services,
    pages: pages >= 1 && pages <= MAX_PLAN_PAGES ? pages : 0,
    oneTimeAddOns: normalizeOneTimeAddOns(raw.oneTimeAddOns),
    billing: raw.billing === 'once' ? 'once' : 'month',
    catalogType,
    derived: raw.derived === true,
    needsConfirmation: raw.needsConfirmation === true,
  };
}

/** The pricing snapshot taken when the offer was built, or null. */
export function normalizeOfferPricing(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const multiplier = toNumber(raw.oneTimeMultiplier, NaN);
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 36) return null;
  return {
    oneTimeMultiplier: multiplier,
    source: sanitizeText(raw.source).slice(0, 80),
  };
}

/**
 * Carries the forward-compatible keys, then normalizes the owned plan keys. A stored plan or
 * pricing this code cannot read stays as stored (a later batch's shape survives) and is ignored by
 * readers and by the content hash; null clears it.
 */
function withPlanKeys(target, source, futureKeys) {
  carryFutureKeys(target, source, futureKeys);
  for (const [key, normalize] of [['plan', normalizeOfferPlan], ['pricing', normalizeOfferPricing]]) {
    if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === undefined) continue;
    if (source[key] === null) {
      delete target[key];
      continue;
    }
    const value = normalize(source[key]);
    if (value) target[key] = value;
  }
  return target;
}

// `strict` drops the forward-compatible keys (forward compatibility). offerContentHash uses it, so the
// fingerprint of an offer never depends on keys this code does not understand.
export function normalizeOfferProduct(raw = {}, { strict = false } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const kind = sanitizeText(source.kind) === 'tier' ? 'tier' : 'custom';
  const tierId = kind === 'tier' ? normalizeOfferTierId(source.tierId) : '';
  const pages = Math.max(0, Math.round(toNumber(source.pages, 0)));
  const product = {
    id: sanitizeText(source.id) || `prod-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    tierId,
    name: sanitizeText(source.name).slice(0, 160),
    pages,
    includes: sanitizeList(source.includes).slice(0, 40),
    note: sanitizeText(source.note).slice(0, 1200),
    priceExMva: Math.max(0, Math.round(toNumber(source.priceExMva, 0))),
    deliveryWeeks: Math.max(0, Math.round(toNumber(source.deliveryWeeks, 0))),
    deliveryWorkDays: Math.max(0, Math.round(toNumber(source.deliveryWorkDays, 0))),
  };
  return strict ? product : carryFutureKeys(product, source, FUTURE_OFFER_PRODUCT_KEYS);
}

export function normalizeOfferProducts(list, { strict = false } = {}) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => normalizeOfferProduct(item, { strict }))
    .filter((item) => item.name || item.priceExMva || item.includes.length);
}

export function normalizeOfferFee(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const name = sanitizeText(source.name).slice(0, 160);
  const price = Math.max(0, Math.round(toNumber(source.price, 0)));
  if (!name || price <= 0) return null;
  return { name, price };
}

export function normalizeOfferAlternative(raw = {}, { strict = false } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const products = normalizeOfferProducts(source.products, { strict });
  if (!products.length) return null;
  const billing = source.billing === 'once' ? 'once' : 'month';
  const oneTimeFees = Array.isArray(source.oneTimeFees)
    ? source.oneTimeFees.map(normalizeOfferFee).filter(Boolean)
    : [];
  const fromProduct = products[0]?.kind === 'tier' ? products[0].tierId : CUSTOM_TIER_ID;
  const alternative = {
    products,
    billing,
    oneTimeFees,
    tierId: normalizeOfferTierId(source.tierId) || fromProduct || '',
  };
  return strict ? alternative : withPlanKeys(alternative, source, FUTURE_OFFER_ALTERNATIVE_KEYS);
}

export function normalizeOfferAlternatives(list, fallback = {}, { strict = false } = {}) {
  const raw = Array.isArray(list)
    ? list.map((item) => normalizeOfferAlternative(item, { strict })).filter(Boolean)
    : [];
  if (raw.length >= 2) return raw.slice(0, 2);
  if (raw.length === 1) return raw;
  const products = normalizeOfferProducts(fallback.products, { strict });
  if (!products.length) return [];
  const billing = fallback.billing === 'once' ? 'once' : 'month';
  const oneTimeFees = Array.isArray(fallback.oneTimeFees)
    ? fallback.oneTimeFees.map(normalizeOfferFee).filter(Boolean)
    : [];
  return [{
    products,
    billing,
    oneTimeFees,
    tierId: normalizeOfferTierId(fallback.tierId) || products[0]?.tierId || '',
  }];
}

export function offerHasDualAlternatives(offer = {}) {
  return normalizeOfferAlternatives(offer?.alternatives, offer).length >= 2;
}

export function parseChosenOfferIndex(value, alternativeCount = 0) {
  if (Number(alternativeCount) < 2) return { ok: true, index: null };
  if (value === 0 || value === 1 || value === '0' || value === '1') {
    return { ok: true, index: Number(value) };
  }
  return { ok: false, index: null, error: 'Velg Tilbud 1 eller Tilbud 2 før du aksepterer.' };
}

export function flattenOfferToChosen(offer = {}, index = 0) {
  const alts = normalizeOfferAlternatives(offer?.alternatives, offer);
  const chosen = alts[index];
  if (!chosen) return null;
  const flattened = {
    chosenOfferIndex: index,
    tierId: chosen.tierId,
    products: chosen.products,
    billing: chosen.billing,
    oneTimeFees: chosen.oneTimeFees,
    alternatives: alts,
  };
  // Offer plan: the chosen alternative's plan, pricing and DPA version travel with it. A stored offer
  // keeps them per alternative; updateSalesOffer never takes them from a patch.
  for (const key of ['plan', 'pricing', 'dpaVersion']) {
    if (chosen[key] !== undefined) flattened[key] = chosen[key];
  }
  return flattened;
}

export function normalizeContractSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const products = normalizeOfferProducts(raw.products);
  const monthlyExMva = Math.max(0, Math.round(toNumber(raw.monthlyExMva, products.reduce((sum, item) => sum + item.priceExMva, 0))));
  return {
    title: sanitizeText(raw.title).slice(0, 160),
    products,
    monthlyExMva,
    deliveryWeeks: Math.max(0, Math.round(toNumber(raw.deliveryWeeks, 0))),
    extraTerms: sanitizeList(raw.extraTerms).slice(0, 20),
    scopeSummary: sanitizeText(raw.scopeSummary).slice(0, 2000),
  };
}

const PARTY_KEYS = ['businessName', 'orgNumber', 'address', 'contactPerson', 'contactEmail'];

/** Empty string means "use the client card". Org is stored as digits only. */
export function normalizeOfferParty(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const party = {};
  for (const key of PARTY_KEYS) {
    const value = sanitizeText(source[key]);
    party[key] = key === 'orgNumber' ? value.replace(/\D+/g, '').slice(0, 9) : value.slice(0, 300);
  }
  return party;
}

function normalizeEmail(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    subject: sanitizeText(source.subject).slice(0, 300),
    preheader: sanitizeText(source.preheader).slice(0, 300),
    html: String(source.html || '').slice(0, MAX_HTML_LENGTH),
  };
}

function normalizeHistory(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => ({
      at: sanitizeText(entry?.at) || nowIso(),
      by: sanitizeText(entry?.by),
      action: sanitizeText(entry?.action),
      note: sanitizeText(entry?.note).slice(0, 600),
    }))
    .filter((entry) => entry.action)
    .slice(-MAX_HISTORY);
}

export function normalizeClientIntent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const wants = sanitizeList(raw.wants).slice(0, 8);
  const uncertainties = sanitizeList(raw.uncertainties).slice(0, 8);
  const headline = sanitizeText(raw.headline).slice(0, 280);
  if (!headline && !wants.length && !sanitizeText(raw.plan) && !sanitizeText(raw.notes)) return null;
  return {
    headline,
    wants,
    plan: sanitizeText(raw.plan).slice(0, MAX_INTENT_TEXT),
    notes: sanitizeText(raw.notes).slice(0, MAX_INTENT_TEXT),
    goal: sanitizeText(raw.goal).slice(0, MAX_INTENT_TEXT),
    identity: sanitizeText(raw.identity).slice(0, MAX_INTENT_TEXT),
    customSections: sanitizeText(raw.customSections).slice(0, MAX_INTENT_TEXT),
    uncertainties,
    source: sanitizeText(raw.source) === 'ai' ? 'ai' : 'fallback',
    sourceHash: sanitizeText(raw.sourceHash).slice(0, 64),
    generatedAt: sanitizeText(raw.generatedAt),
  };
}

/** Reps must not change email, price or contract once the offer is with admin or verified. */
export function offerContentIsLocked(offer = {}) {
  const status = normalizeOfferStatus(offer?.status);
  return status === 'review-requested' || status === 'verified' || status === 'sent';
}

/** Drafts, and Signer nå sends until the full letter is approved, may still receive Fireflies copy. */
export function offerLetterCanFill(offer = {}) {
  const status = normalizeOfferStatus(offer?.status);
  if (status === 'sent') {
    return normalizeOfferSentContent(offer.sentContent) === 'contract'
      && !sanitizeText(offer.letterApprovedAt);
  }
  return status === 'draft';
}

export function normalizeSalesOffer(raw = {}) {
  const createdAt = sanitizeText(raw.createdAt) || nowIso();
  const contract = raw.contract && typeof raw.contract === 'object' ? raw.contract : {};
  const offer = {
    id: sanitizeText(raw.id) || makeId(),
    salesClientId: sanitizeText(raw.salesClientId),
    ownerId: sanitizeText(raw.ownerId),
    createdBy: sanitizeText(raw.createdBy),
    status: normalizeOfferStatus(raw.status),
    reviewRequested: Boolean(raw.reviewRequested),
    tierId: normalizeOfferTierId(raw.tierId),
    /** Rep absorbed the VAT: listed prices are what the client pays incl. 25 % MVA (default: MVA added on top). */
    mvaIncluded: Boolean(raw.mvaIncluded),
    email: normalizeEmail(raw.email),
    /** Per-offer replacements for the contract block. Empty fields fall back to the client card. */
    party: normalizeOfferParty(raw.party),
    products: normalizeOfferProducts(raw.products),
    alternatives: normalizeOfferAlternatives(raw.alternatives, raw),
    chosenOfferIndex: (() => {
      const parsed = parseChosenOfferIndex(raw.chosenOfferIndex, 2);
      return parsed.ok && (parsed.index === 0 || parsed.index === 1) ? parsed.index : null;
    })(),
    /** Content hash at the moment the rep approved the full preview; must match on send. */
    previewHash: sanitizeText(raw.previewHash),
    previewedAt: sanitizeText(raw.previewedAt),
    contract: {
      summary: normalizeContractSummary(contract.summary),
      generatedAt: sanitizeText(contract.generatedAt),
      pdfPath: sanitizeText(contract.pdfPath),
    },
    meetingIds: normalizeOfferMeetingIds(raw.meetingIds, raw.meetingId),
    meetingId: normalizeOfferMeetingIds(raw.meetingIds, raw.meetingId)[0] || '',
    meetingSource: sanitizeText(raw.meetingSource) === 'manual' ? 'manual' : '',
    adminNote: sanitizeText(raw.adminNote).slice(0, 2000),
    clientIntent: normalizeClientIntent(raw.clientIntent),
    history: normalizeHistory(raw.history),
    reviewRequestedAt: sanitizeText(raw.reviewRequestedAt),
    verifiedAt: sanitizeText(raw.verifiedAt),
    verifiedBy: sanitizeText(raw.verifiedBy),
    sentAt: sanitizeText(raw.sentAt),
    sentTo: sanitizeText(raw.sentTo),
    sentBy: sanitizeText(raw.sentBy),
    /** `contract` = in-meeting send (PDF / portal agreement, no transcript letter). `full` = the offer e-mail. */
    sentContent: normalizeOfferSentContent(raw.sentContent),
    /** Preview/PDF language. Empty and unknown values are Norwegian. */
    contractLanguage: normalizeContractLanguage(raw.contractLanguage),
    letterApprovedAt: sanitizeText(raw.letterApprovedAt),
    delivery: normalizeOfferDelivery(raw.delivery),
    dueDate: normalizeDueDate(raw.dueDate),
    createdAt,
    updatedAt: sanitizeText(raw.updatedAt) || createdAt,
  };
  // Offer plan owns plan and pricing; forward compatibility: keys a later batch writes (dpaVersion, ext) survive this code.
  return withPlanKeys(offer, raw, FUTURE_OFFER_KEYS);
}

function readAll() {
  return readOffersFile().map(normalizeSalesOffer);
}

function byUpdatedDesc(a, b) {
  return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
}

export function listSalesOffers({ ownerId = '', status = '', salesClientId = '' } = {}) {
  const owner = sanitizeText(ownerId);
  const wanted = sanitizeText(status);
  const clientId = sanitizeText(salesClientId);
  return readAll()
    .filter((offer) => (!owner || offer.ownerId === owner))
    .filter((offer) => (!wanted || offer.status === wanted))
    .filter((offer) => (!clientId || offer.salesClientId === clientId))
    .sort(byUpdatedDesc);
}

export function getSalesOfferById(id) {
  const target = sanitizeText(id);
  if (!target) return null;
  return readAll().find((offer) => offer.id === target) || null;
}

/** The offer a rep is currently working on for this client: the newest one (sent offers stay visible). */
export function latestOffersByClient() {
  const map = new Map();
  for (const offer of readAll()) {
    const id = offer.salesClientId;
    if (!id) continue;
    const prev = map.get(id);
    if (!prev || String(offer.updatedAt) > String(prev.updatedAt)) map.set(id, offer);
  }
  return map;
}

export function getOfferForClient(salesClientId) {
  const target = sanitizeText(salesClientId);
  if (!target) return null;
  return readAll().filter((offer) => offer.salesClientId === target).sort(byUpdatedDesc)[0] || null;
}

/** Offer counts per status. `excludeSalesClientIds` leaves out test clients (test-client flag). */
export function countOffersByStatus({ excludeSalesClientIds = null } = {}) {
  const skip = excludeSalesClientIds instanceof Set ? excludeSalesClientIds : new Set(excludeSalesClientIds || []);
  const counts = Object.fromEntries(OFFER_STATUSES.map((status) => [status, 0]));
  for (const offer of readAll()) {
    if (skip.has(offer.salesClientId)) continue;
    counts[offer.status] = (counts[offer.status] || 0) + 1;
  }
  return counts;
}

function appendHistory(offer, entry) {
  const next = [...(offer.history || []), { at: nowIso(), ...entry }];
  return next.slice(-MAX_HISTORY);
}

export function createSalesOffer(input = {}, { actor = '' } = {}) {
  const list = readAll();
  const offer = normalizeSalesOffer({
    ...input,
    id: makeId(),
    status: 'draft',
    history: [{ at: nowIso(), by: sanitizeText(actor), action: 'created' }],
    createdBy: sanitizeText(input.createdBy || actor),
    createdAt: nowIso(),
    updatedAt: nowIso(),
  });
  list.push(offer);
  writeOffersFile(list);
  return offer;
}

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Stored products by id: the offer's own, each alternative's and the contract summary's. */
function storedProductsById(current = {}) {
  const byId = new Map();
  const add = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      const id = sanitizeText(item?.id);
      if (id && !byId.has(id)) byId.set(id, item);
    }
  };
  add(current?.products);
  for (const alternative of Array.isArray(current?.alternatives) ? current.alternatives : []) add(alternative?.products);
  add(current?.contract?.summary?.products);
  return byId;
}

function guardPatchProducts(list, stored) {
  if (!Array.isArray(list)) return list;
  return list.map((item) => {
    if (!isPlainRecord(item)) return item;
    const clean = withoutKeys(item, FUTURE_OFFER_PRODUCT_KEYS);
    const prior = stored.get(sanitizeText(item.id));
    return prior ? carryFutureKeys(clean, prior, FUTURE_OFFER_PRODUCT_KEYS) : clean;
  });
}

/**
 * Forward compatibility: keys a later batch owns on an offer (plan, pricing, dpaVersion, products[].services,
 * products[].oneTimeAddOns, ext) come only from the stored offer, never from a patch. A rep's
 * composer body therefore cannot grant services, and a product edit by this code keeps the keys
 * the stored product with the same id carries (alternatives: the stored one at the same index).
 * Returns a new patch.
 */
export function withoutFutureOfferPatchKeys(patch = {}, current = {}) {
  if (!isPlainRecord(patch)) return {};
  const stored = storedProductsById(current);
  const out = withoutKeys(patch, FUTURE_OFFER_KEYS);
  if (Array.isArray(out.products)) out.products = guardPatchProducts(out.products, stored);
  if (Array.isArray(out.alternatives)) {
    const priorAlternatives = Array.isArray(current?.alternatives) ? current.alternatives : [];
    out.alternatives = out.alternatives.map((alternative, index) => {
      if (!isPlainRecord(alternative)) return alternative;
      const clean = withoutKeys(alternative, FUTURE_OFFER_ALTERNATIVE_KEYS);
      if (Array.isArray(clean.products)) clean.products = guardPatchProducts(clean.products, stored);
      const prior = priorAlternatives[index];
      return isPlainRecord(prior) ? carryFutureKeys(clean, prior, FUTURE_OFFER_ALTERNATIVE_KEYS) : clean;
    });
  }
  if (isPlainRecord(out.contract) && isPlainRecord(out.contract.summary) && Array.isArray(out.contract.summary.products)) {
    out.contract = {
      ...out.contract,
      summary: { ...out.contract.summary, products: guardPatchProducts(out.contract.summary.products, stored) },
    };
  }
  return out;
}

/**
 * Offer plan: plans and pricing snapshots come from the server's own quote build, never from a body.
 * Copies plan and pricing of each `built` alternative (buildOfferFromMeetingQuote output) onto
 * the patch's alternative at the same index, and the top-level ones onto the patch.
 */
function withQuotePlans(patch, built) {
  if (!built || typeof built !== 'object') return patch;
  const out = { ...patch };
  const builtAlternatives = Array.isArray(built.alternatives) ? built.alternatives : [];
  if (Array.isArray(out.alternatives)) {
    out.alternatives = out.alternatives.map((alternative, index) => {
      const source = builtAlternatives[index];
      if (!isPlainRecord(alternative) || !isPlainRecord(source)) return alternative;
      const next = { ...alternative };
      const plan = normalizeOfferPlan(source.plan);
      const pricing = normalizeOfferPricing(source.pricing);
      if (plan) next.plan = plan;
      if (pricing) next.pricing = pricing;
      return next;
    });
  }
  const plan = normalizeOfferPlan(built.plan);
  const pricing = normalizeOfferPricing(built.pricing);
  if (plan) out.plan = plan;
  if (pricing) out.pricing = pricing;
  return out;
}

/**
 * `quotePlans`: the buildOfferFromMeetingQuote result this patch was made from. Only server code
 * that rebuilds an offer from the stored meeting quote passes it; its plans replace the stored ones.
 */
export function updateSalesOffer(id, rawPatch = {}, { actor = '', action = 'updated', note = '', quotePlans = null } = {}) {
  const list = readAll();
  const index = list.findIndex((offer) => offer.id === sanitizeText(id));
  if (index === -1) return null;
  const current = list[index];
  const patch = withQuotePlans(withoutFutureOfferPatchKeys(rawPatch, current), quotePlans);
  const merged = normalizeSalesOffer({
    ...current,
    ...patch,
    email: patch.email ? { ...current.email, ...patch.email } : current.email,
    party: patch.party ? { ...current.party, ...patch.party } : current.party,
    contract: patch.contract ? { ...current.contract, ...patch.contract } : current.contract,
    id: current.id,
    salesClientId: current.salesClientId,
    createdAt: current.createdAt,
    createdBy: current.createdBy,
    history: action ? appendHistory(current, { by: sanitizeText(actor), action, note }) : current.history,
    updatedAt: nowIso(),
  });
  list[index] = merged;
  writeOffersFile(list);
  return merged;
}

/**
 * Sales-side autosave. Reuses the client's current offer unless it was already sent,
 * in which case a fresh draft is started so the sent record stays intact.
 */
export function upsertClientOfferDraft(salesClientId, patch = {}, { actor = '', ownerId = '' } = {}) {
  const current = getOfferForClient(salesClientId);
  if (current && current.status !== 'sent') {
    // Content is locked for the rep while admin reviews or after verification.
    if (offerContentIsLocked(current) && current.status !== 'sent' && !patch.__allowVerifiedEdit) {
      return current;
    }
    const { __allowVerifiedEdit, ...rest } = patch;
    return updateSalesOffer(current.id, rest, { actor, action: '' });
  }
  const { __allowVerifiedEdit, ...rest } = patch;
  return createSalesOffer({ ...rest, salesClientId, ownerId: ownerId || rest.ownerId }, { actor });
}

export function requestOfferReview(id, { actor = '', note = '' } = {}) {
  return updateSalesOffer(id, {
    status: 'review-requested',
    reviewRequested: true,
    reviewRequestedAt: nowIso(),
  }, { actor, action: 'review-requested', note });
}

export function verifySalesOffer(id, { actor = '', adminNote = '' } = {}) {
  return updateSalesOffer(id, {
    status: 'verified',
    verifiedAt: nowIso(),
    verifiedBy: sanitizeText(actor),
    adminNote: sanitizeText(adminNote),
  }, { actor, action: 'verified', note: adminNote });
}

/**
 * Unlock a verified offer. Default puts it back in the admin queue (`review-requested`) so the admin can keep
 * editing; `toDraft` hands it back to the sales rep as an editable draft instead.
 */
export function reopenSalesOffer(id, { actor = '', note = '', toDraft = false } = {}) {
  return updateSalesOffer(id, {
    status: toDraft ? 'draft' : 'review-requested',
    verifiedAt: '',
    verifiedBy: '',
  }, { actor, action: toDraft ? 'returned-to-sales' : 'reopened', note });
}

export function normalizeOfferDelivery(value = '') {
  const channel = sanitizeText(value).toLowerCase();
  if (channel === 'portal' || channel === 'both') return channel;
  return 'email';
}

/** Empty stays empty so older sent offers are not relabeled. */
export function normalizeOfferSentContent(value = '') {
  const raw = sanitizeText(value).toLowerCase();
  if (raw === 'contract' || raw === 'full') return raw;
  return '';
}

/** Email, asoldi.com, or both. A missing choice stays email-only. */
export function normalizeOfferChannels(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const channels = [];
  const raw = Array.isArray(source.channels) ? source.channels : [];
  for (const item of raw) {
    const value = sanitizeText(item).toLowerCase();
    if ((value === 'email' || value === 'portal') && !channels.includes(value)) channels.push(value);
  }
  if (channels.length) return channels;
  const delivery = sanitizeText(source.delivery).toLowerCase();
  if (delivery === 'both') return ['email', 'portal'];
  if (delivery === 'portal') return ['portal'];
  return ['email'];
}

export function markSalesOfferSent(id, { actor = '', to = '', pdfPath = '', delivery = 'email', sentContent = '' } = {}) {
  const current = getSalesOfferById(id);
  if (!current) return null;
  const channel = normalizeOfferDelivery(delivery);
  const content = normalizeOfferSentContent(sentContent);
  const sent = updateSalesOffer(id, {
    status: 'sent',
    sentAt: nowIso(),
    sentTo: sanitizeText(to),
    sentBy: sanitizeText(actor),
    delivery: channel,
    sentContent: content,
    contract: { ...current.contract, pdfPath: sanitizeText(pdfPath) || current.contract.pdfPath },
  }, { actor, action: 'sent', note: `${channel}${content ? `:${content}` : ''}:${sanitizeText(to)}` });
  return (sent && stampOfferLegalVersions(sent.id)) || sent;
}

/**
 * Legal clause catalog (legal.catalogTexts): stamps a sent offer with the DPA version (dpaVersion,
 * also on each alternative) and the catalog version (ext.legal.catalogVersion) its contract was
 * rendered with, plus what each tier contained (ext.legal.tiers) and the client's agreed keywords
 * (ext.legal.agreedKeywordsText), so the contract keeps that scope. Signing the offer then accepts
 * those versions. Returns the stamped offer, or null while the switch is off (nothing is written).
 * An already stamped offer is returned as is. The content hash includes dpaVersion, so a preview
 * approval that was current is carried over.
 */
export function stampOfferLegalVersions(id, { settings = null } = {}) {
  if (!legalCatalogEnabled({ settings })) return null;
  const list = readAll();
  const index = list.findIndex((offer) => offer.id === sanitizeText(id));
  if (index === -1) return null;
  const current = list[index];
  if (current.status !== 'sent') return null;
  const legal = isPlainRecord(current.ext?.legal) ? current.ext.legal : {};
  const stamp = offerSendStamp(current);
  if (current.dpaVersion === stamp.dpaVersion && Number(legal.catalogVersion) === stamp.catalogVersion) return current;
  const frozen = { tiers: stamp.tiers, ...(typeof stamp.agreedKeywordsText === 'string' ? { agreedKeywordsText: stamp.agreedKeywordsText } : {}) };
  const previewWasCurrent = offerPreviewIsCurrent(current);
  const next = {
    ...current,
    dpaVersion: stamp.dpaVersion,
    alternatives: (current.alternatives || []).map((alternative) => ({ ...alternative, dpaVersion: stamp.dpaVersion })),
    ext: { ...(isPlainRecord(current.ext) ? current.ext : {}), legal: { ...legal, catalogVersion: stamp.catalogVersion, stampedAt: nowIso(), ...frozen } },
  };
  if (previewWasCurrent) next.previewHash = offerContentHash(next);
  const merged = normalizeSalesOffer(next);
  list[index] = merged;
  writeOffersFile(list);
  return merged;
}

/** Full Fireflies letter went out after a Signer nå send. Keeps first sentAt. */
export function markSalesOfferLetterApproved(id, { actor = '' } = {}) {
  const current = getSalesOfferById(id);
  if (!current || current.status !== 'sent') return null;
  if (sanitizeText(current.letterApprovedAt)) return current;
  return updateSalesOffer(id, {
    sentContent: 'full',
    letterApprovedAt: nowIso(),
  }, { actor, action: 'letter-approved' });
}

/** Re-mail a sent offer. Keeps first sentAt / Checkup / contractSentAt; only appends history. */
export function markSalesOfferResent(id, { actor = '', to = '' } = {}) {
  const current = getSalesOfferById(id);
  if (!current || current.status !== 'sent') return null;
  const recipient = sanitizeText(to) || current.sentTo;
  return updateSalesOffer(id, {}, {
    actor,
    action: 'resent',
    note: `${current.delivery || 'email'}${current.sentContent ? `:${current.sentContent}` : ''}:${recipient}`,
  });
}

export function deleteSalesOffer(id) {
  const list = readAll();
  const next = list.filter((offer) => offer.id !== sanitizeText(id));
  if (next.length === list.length) return false;
  writeOffersFile(next);
  return true;
}

/** Whether this offer must be verified by an admin before a rep may send it. */
export function offerNeedsVerification(offer = {}) {
  if (Boolean(offer.reviewRequested)) return true;
  if (offer.tierId === CUSTOM_TIER_ID) return true;
  return normalizeOfferAlternatives(offer?.alternatives, offer).some((alt) => alt.tierId === CUSTOM_TIER_ID);
}

function partyOverrides(raw = {}) {
  const party = normalizeOfferParty(raw);
  return Object.fromEntries(PARTY_KEYS.filter((key) => party[key]).map((key) => [key, party[key]]));
}

/**
 * Fingerprint of everything the client will actually receive. The rep must approve a full preview of
 * exactly this content before sending; any later edit changes the hash and invalidates the approval.
 */
export function offerContentHash(offer = {}, { includeParty = true } = {}) {
  const payload = {
    subject: sanitizeText(offer?.email?.subject),
    preheader: sanitizeText(offer?.email?.preheader),
    html: String(offer?.email?.html || ''),
    products: normalizeOfferProducts(offer?.products, { strict: true }),
    mvaIncluded: Boolean(offer?.mvaIncluded),
    tierId: sanitizeText(offer?.tierId),
    summary: offer?.contract?.summary || null,
  };
  const alternatives = normalizeOfferAlternatives(offer?.alternatives, { products: [] }, { strict: true });
  if (alternatives.length >= 2) payload.alternatives = alternatives;
  if (offer?.chosenOfferIndex === 0 || offer?.chosenOfferIndex === 1) payload.chosenOfferIndex = offer.chosenOfferIndex;
  if (includeParty) payload.party = partyOverrides(offer?.party);
  const contractLanguage = normalizeContractLanguage(offer?.contractLanguage);
  if (contractLanguage !== 'nb') payload.contractLanguage = contractLanguage;
  // Offer plan: plan, pricing and DPA version count only when stored, so offers without them (every
  // offer sent before this batch) keep their hash.
  const planData = offerPlanFingerprint(offer);
  if (planData) payload.planData = planData;
  return createHash('sha1').update(JSON.stringify(payload)).digest('hex');
}

/** Stored plan, pricing and DPA version of an offer and its alternatives, or null when it has none. */
export function offerPlanFingerprint(offer = {}) {
  const rawAlternatives = Array.isArray(offer?.alternatives) ? offer.alternatives : [];
  const alternatives = rawAlternatives.map((alternative) => ({
    plan: normalizeOfferPlan(alternative?.plan),
    pricing: normalizeOfferPricing(alternative?.pricing),
    dpaVersion: sanitizeText(alternative?.dpaVersion),
  }));
  const top = {
    plan: normalizeOfferPlan(offer?.plan),
    pricing: normalizeOfferPricing(offer?.pricing),
    dpaVersion: sanitizeText(offer?.dpaVersion),
  };
  const has = (entry) => Boolean(entry.plan || entry.pricing || entry.dpaVersion);
  if (!has(top) && !alternatives.some(has)) return null;
  return { offer: top, alternatives };
}

export function offerPreviewIsCurrent(offer = {}) {
  if (!offer?.previewHash) return false;
  if (offer.previewHash === offerContentHash(offer)) return true;
  // Approvals stored before party was part of the fingerprint still count
  // when this offer has no contract-block overrides.
  return offer.previewHash === offerContentHash(offer, { includeParty: false })
    && Object.keys(partyOverrides(offer?.party)).length === 0;
}

export function markOfferPreviewed(id, { actor = '' } = {}) {
  const current = getSalesOfferById(id);
  if (!current) return null;
  return updateSalesOffer(id, {
    previewHash: offerContentHash(current),
    previewedAt: nowIso(),
  }, { actor, action: 'previewed' });
}

export function offerCanBeSentBySales(offer = {}) {
  if (!offer || offer.status === 'sent') return false;
  if (offerNeedsVerification(offer)) return offer.status === 'verified';
  return true;
}
