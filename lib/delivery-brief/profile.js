/**
 * The profile block of a delivery brief (asoldi.brief.profile/1). Pure: no clock, no I/O.
 * Website and business fields only. Internal data never enters this object.
 *
 * Precedence for website fields: an admin profile review, then iteration, workshop, demo, sales,
 * booker, a portal value, then a card or template seed. Seeds never raise a conflict.
 * For business contact and company fields the portal wins over every meeting (the disagreement
 * is still recorded). Values of business fields are references, never copies.
 */
import { readFileSync } from 'node:fs';
import { domainToASCII, fileURLToPath } from 'node:url';
import { CLIENT_DATA_POINTS } from '../client-data-points.js';
import { isValidDomainName, normalizeDomainInput, normalizeDomainSetup } from '../domain-setup.js';
import { JACCARD_MIN, PURPOSE_RANK, compareByPrecedence } from './reduce.js';
import { phoneDigitsKey, phoneValueBlocked, withoutRoleWords } from './redact.js';
import { SHA256_RE, canonicalJson, isPlainObject, jaccard, normalizeSpace, sha256, text, tokenSet } from './text.js';

/** The portal domain question. The same read as kundedataDomain, kept here so this file does not load the workshop module. */
function kundedataDomain(bank = {}) {
  return text(bank?.websiteCreatorQuestions?.websiteDomain);
}

export { phoneDigitsKey };

const PROFILE_SCHEMA = 'asoldi.brief.profile/1';
const GOAL_CATEGORIES = new Set(['contact', 'call', 'book', 'quote', 'buy', 'visit', 'lead-capture', 'portal', 'learn', 'other']);
const SETUP_VALUES = new Set(['help-requested', 'waiting-purchase', 'nameservers-submitted']);
const PURPOSES = new Set(['sales', 'demo', 'workshop', 'iteration', 'booker']);
const LIST_FIELDS = new Set(['website.sections', 'website.pages.important', 'website.pages.new', 'website.routing.nav', 'website.edits', 'website.outOfScope']);
const ENUM_FIELDS = new Set(['website.goal.category', 'website.domain.ownership', 'website.domain.setup']);
// The schema's values for the enum fields: any other value (free text from a meeting) is no candidate;
// website.domain.name takes only a valid domain name.
const ENUM_VALUES = {
  'website.goal.category': GOAL_CATEGORIES,
  'website.domain.ownership': new Set(['owned', 'buy', '']),
  'website.domain.setup': new Set(['', ...SETUP_VALUES]),
};

function enumAllows(path, value) {
  // A domain name is a valid domain ("kari-fiktivsen.example", "frisør-kari.no" via its ASCII form),
  // never free text or a bare name. The value itself stays as written.
  if (path === 'website.domain.name') {
    const domain = normalizeDomainInput(value);
    const ascii = domain ? domainToASCII(domain) : '';
    return Boolean(ascii) && isValidDomainName(ascii);
  }
  const allowed = ENUM_VALUES[path];
  return !allowed || allowed.has(text(value).toLowerCase());
}
// Free-text fields: two transcript phrasings of one meeting never disagree with each other (see decideScalar).
const FREE_TEXT_PROFILE_PATHS = new Set(['business.businessWhat', 'business.audience', 'business.tone', 'website.goal.text']);
const LANGUAGE_PLACEHOLDER = 'norsk (norge)';
const DEFAULT_HOURS = [
  ['Mandag', '08:00', '16:00', false],
  ['Tirsdag', '08:00', '16:00', false],
  ['Onsdag', '08:00', '16:00', false],
  ['Torsdag', '08:00', '16:00', false],
  ['Fredag', '08:00', '16:00', false],
  ['Lørdag', '10:00', '14:00', true],
  ['Søndag', '10:00', '14:00', true],
];

const BUSINESS = [
  { field: 'companyName', facts: ['identity.brandName'], points: ['business-name'], pairs: [['identity.brandName', 'business-name']] },
  { field: 'industry', facts: [], points: ['industry'], pairs: [] },
  { field: 'orgNumber', facts: ['identity.orgNumber'], points: ['org-number'], pairs: [['identity.orgNumber', 'org-number']] },
  { field: 'email', facts: ['contact.email'], points: ['company-email'], pairs: [['contact.email', 'company-email']] },
  { field: 'phone', facts: ['contact.phone'], points: ['phone'], pairs: [['contact.phone', 'phone']] },
  { field: 'address', facts: ['contact.address', 'contact.town', 'contact.addressVisibility', 'contact.serviceArea'], points: ['address', 'town'], pairs: [['contact.address', 'address'], ['contact.town', 'town']] },
  { field: 'onlineOnly', facts: ['contact.onlineOnly'], points: [], pairs: [] },
  { field: 'openingHours', facts: ['contact.openingHours'], points: ['opening-hours'], pairs: [['contact.openingHours', 'opening-hours']] },
  { field: 'socials', facts: ['socials.instagram', 'socials.facebook', 'socials.linkedin', 'socials.tiktok', 'socials.youtube'], points: ['instagram', 'facebook', 'social-links'], pairs: [['socials.instagram', 'instagram'], ['socials.facebook', 'facebook']] },
  { field: 'businessWhat', facts: ['positioning.businessWhat'], points: ['business-what'], pairs: [['positioning.businessWhat', 'business-what']] },
  { field: 'audience', facts: ['positioning.audience'], points: ['target-audience'], pairs: [['positioning.audience', 'target-audience']] },
  { field: 'tone', facts: ['positioning.toneOfVoice'], points: ['tone'], pairs: [['positioning.toneOfVoice', 'tone']] },
  { field: 'language', facts: ['language'], points: ['language'], pairs: [] },
];
const MULTI_REF = new Set(['address', 'socials']);
// language is not a single fact path, so a value on business.language is refused.
const PAIRED_FACT = {
  companyName: 'identity.brandName',
  orgNumber: 'identity.orgNumber',
  email: 'contact.email',
  phone: 'contact.phone',
  address: 'contact.address',
  onlineOnly: 'contact.onlineOnly',
  openingHours: 'contact.openingHours',
  businessWhat: 'positioning.businessWhat',
  audience: 'positioning.audience',
  tone: 'positioning.toneOfVoice',
};

/** The single facts path a business profile value is stored on, or '' when there is none. */
export function pairedBusinessFactPath(profilePath) {
  const field = text(profilePath, 120);
  if (!field.startsWith('business.')) return '';
  return PAIRED_FACT[field.slice('business.'.length)] || '';
}

/** Website and business fields that are not lists. */
export function isScalarProfilePath(profilePath) {
  const field = text(profilePath, 120);
  return profileFieldPaths().includes(field) && !LIST_FIELDS.has(field);
}

const POINT_BY_ID = new Map(CLIENT_DATA_POINTS.map((point) => [point.id, point]));
let bankEntries = null;

function questionEntries() {
  if (!bankEntries) {
    const path = fileURLToPath(new URL('../workshop-guide/question-bank.json', import.meta.url));
    bankEntries = JSON.parse(readFileSync(path, 'utf8')).entries;
  }
  return bankEntries;
}

/** Question-bank paths with dataSet website or business, in bank order. */
export function profileFieldPaths() {
  return questionEntries().filter((entry) => entry.dataSet === 'website' || entry.dataSet === 'business').map((entry) => entry.fieldPath);
}

/** Question-bank paths with dataSet internal, in bank order. */
export function internalFieldPaths() {
  return questionEntries().filter((entry) => entry.dataSet === 'internal').map((entry) => entry.fieldPath);
}

function dig(obj, path) {
  return String(path || '').split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), obj);
}

function getPath(target, path) {
  return dig(target, path);
}

function putPath(root, path, value) {
  const keys = path.split('.');
  let node = root;
  for (const key of keys.slice(0, -1)) {
    if (!isPlainObject(node[key])) node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

function staffRole(person) {
  if (person?.role === 'admin') return 'developer';
  return person?.role === 'sales' || person?.role === 'developer' ? person.role : '';
}

/** Lowercase first names of the client-side people (contact person, guests, internal contact persons). */
export function clientFirstNames(knownNames) {
  const out = new Set();
  for (const entry of Array.isArray(knownNames) ? knownNames : []) {
    if (entry?.role !== 'client') continue;
    const first = normalizeSpace(entry.name).split(' ')[0];
    if (first) out.add(first);
  }
  return out;
}

/**
 * A named speaker becomes client, sales or developer. An empty speaker is unknown. Names are compared
 * case-insensitively. A first name alone that one staff member has is that staff role, unless a
 * client-side person (`clientNames`, lowercase first names) has the same first name: then unknown.
 */
export function speakerRole(name, staff = [], clientNames = new Set()) {
  const full = normalizeSpace(name);
  if (!full) return 'unknown';
  const parts = full.split(' ').filter(Boolean);
  const fl = parts.length >= 2 ? `${parts[0]} ${parts[parts.length - 1]}` : '';
  const people = [...(Array.isArray(staff) ? staff : [])].filter((person) => staffRole(person));
  people.sort((a, b) => normalizeSpace(a.name).localeCompare(normalizeSpace(b.name)) || staffRole(a).localeCompare(staffRole(b)));
  if (parts.length === 1) {
    const hits = people.filter((person) => normalizeSpace(person.name).split(' ')[0] === full);
    if (hits.length === 1) return clientNames instanceof Set && clientNames.has(full) ? 'unknown' : staffRole(hits[0]);
    if (hits.length > 1) return 'unknown';
    return 'client';
  }
  let loose = '';
  for (const person of people) {
    const pFull = normalizeSpace(person.name);
    if (!pFull) continue;
    if (pFull === full) return staffRole(person);
    const pParts = pFull.split(' ').filter(Boolean);
    const pFl = pParts.length >= 2 ? `${pParts[0]} ${pParts[pParts.length - 1]}` : '';
    if (!loose && fl && pFl && (fl === pFl || full === pFl || fl === pFull)) loose = staffRole(person);
  }
  return loose || 'client';
}

function eightHex(item, sources) {
  const raw = String(item?.chunkSha || item?.promptHash || sources?.promptHash || '');
  const hex = raw.toLowerCase().replace(/^sha256:/, '').replace(/[^0-9a-f]/g, '');
  if (hex.length >= 8) return hex.slice(0, 8);
  return sha256(raw || String(item?.id || item?.quote || 'profile')).slice(0, 8);
}

function meetingSetBy(item, sources) {
  const purpose = String(item?.purpose || item?.source || 'sales').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'sales';
  return `ai:brief-${purpose}@${eightHex(item, sources)}`;
}

function adminSetBy(by) {
  const id = text(by, 120).replace(/^admin:/, '');
  return `admin:${id || 'staff'}`;
}

function hoursValue(bank) {
  const direct = text(bank?.openingHours?.text || bank?.openingHours?.summary, 500);
  if (direct) return direct;
  const days = Array.isArray(bank?.openingHours?.days) ? bank.openingHours.days : [];
  if (!days.length) return '';
  const isDefault = days.length === DEFAULT_HOURS.length && DEFAULT_HOURS.every((expected, index) => {
    const row = days[index] || {};
    return text(row.day) === expected[0] && text(row.opensAt) === expected[1] && text(row.closesAt) === expected[2] && Boolean(row.closed) === expected[3];
  });
  if (isDefault) return '';
  return days.map((row) => `${text(row.day)} ${row?.closed ? 'stengt' : `${text(row?.opensAt)}-${text(row?.closesAt)}`}`).filter((row) => row.trim()).join('; ');
}

/** A Kundedata value from bank.* only. Card fallbacks (client.contactPhone and the like) are ignored. */
function bankPointValue(pointId, bank) {
  if (!bank || typeof bank !== 'object') return '';
  if (pointId === 'opening-hours') return hoursValue(bank);
  const point = POINT_BY_ID.get(pointId);
  if (!point) return '';
  if (point.list && String(point.list).startsWith('bank.')) {
    const raw = dig(bank, point.list.slice('bank.'.length));
    if (Array.isArray(raw)) {
      const joined = raw.map((entry) => text(entry?.url || entry?.href || entry?.name || entry, 200)).filter(Boolean).join(', ');
      if (joined) return joined;
    }
  }
  for (const token of point.texts || []) {
    if (!String(token).startsWith('bank.')) continue;
    const value = text(dig(bank, token.slice('bank.'.length)), 500);
    if (!value) continue;
    if (pointId === 'language' && value.toLowerCase() === LANGUAGE_PLACEHOLDER) continue;
    return pointId === 'language' ? value.toLowerCase() : value;
  }
  return '';
}

function isPhonePath(path) {
  return path === 'contact.phone' || path === 'business.phone' || path === 'internal.callNumber';
}

function isEmailPath(path) {
  return path === 'contact.email' || path === 'business.email';
}

const SOCIALS_PATH = 'business.socials';
const SOCIAL_HANDLE_RE = /^[\p{L}\p{N}._-]+$/u;
// Hosts (and their subdomains) whose links can name an account, with the platform each one stands for.
const SOCIAL_PLATFORMS = [
  ['instagram.com', 'instagram.com'],
  ['instagr.am', 'instagram.com'],
  ['facebook.com', 'facebook.com'],
  ['fb.com', 'facebook.com'],
  ['fb.me', 'facebook.com'],
  ['linkedin.com', 'linkedin.com'],
  ['tiktok.com', 'tiktok.com'],
  ['youtube.com', 'youtube.com'],
  ['youtu.be', 'youtube.com'],
  ['twitter.com', 'x.com'],
  ['x.com', 'x.com'],
];
// Only these hosts of x.com and twitter.com serve an account page; any other subdomain (help., developer., business.) names none.
const SOCIAL_X_HOSTS = new Set(['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com', 'mobile.x.com', 'mobile.twitter.com', 'm.x.com', 'm.twitter.com']);
// First path segments of x.com that are a page of the site, not an account.
const SOCIAL_X_RESERVED = new Set([
  'i', 'home', 'explore', 'search', 'intent', 'share', 'hashtag', 'settings', 'messages', 'notifications', 'login', 'signup', 'tos',
  'privacy', 'compose', 'status', 'account', 'about', 'jobs', 'lists', 'topics', 'communities', 'download', 'premium',
]);
// A second path segment that is a tab of the account's own page: the account is the first segment. Anything else after
// the account (a post, a photo, a numeric id) is a post and names no account.
const SOCIAL_TABS = {
  'instagram.com': new Set(['reels', 'tagged', 'guide', 'guides']),
  'facebook.com': new Set(['about', 'photos', 'videos', 'posts', 'reviews', 'events', 'community', 'services', 'mentions', 'followers', 'following', 'reels', 'live']),
  'youtube.com': new Set(['videos', 'shorts', 'streams', 'playlists', 'community', 'featured', 'about', 'live', 'podcasts']),
  'linkedin.com': new Set(['about', 'posts', 'people', 'jobs', 'life', 'mycompany']),
  'x.com': new Set(['with_replies', 'media', 'likes', 'highlights', 'articles']),
};
// A LinkedIn profile has sub-pages of its own, with a further segment: in/<x>/details/experience, in/<x>/recent-activity/all.
const LINKEDIN_PROFILE_PAGES = new Set(['details', 'recent-activity']);
// A query that carries a post, a photo or a video: a tab page with one of these in its query is that post, not the account.
const SOCIAL_POST_PARAMS = ['lb', 'v', 'fbid', 'story_fbid', 'set'];
function isTab(platform, segment, params) {
  if (!SOCIAL_TABS[platform]?.has(String(segment).toLowerCase())) return false;
  return !SOCIAL_POST_PARAMS.some((name) => params?.has(name));
}
/** The platform a socials.<slug> fact path stands for: socials.instagram is instagram.com, socials.twitter and socials.x are x.com. */
function socialFactPlatform(slug) {
  return slug === 'twitter' || slug === 'x' ? 'x.com' : `${slug}.com`;
}
const SOCIAL_LABEL_RE = /^(instagram|facebook|linkedin|tiktok|youtube|twitter|x)\s*:\s*/i;
// First path segments that are a page of the site, not an account.
const SOCIAL_RESERVED = new Set([
  'p', 'reel', 'reels', 'stories', 'story', 'explore', 'tv', 'accounts', 'direct', 'about', 'developer', 'legal', 'directory', 'challenge',
  'emails', 'oauth', 'api', 'locations', 'tags', 'tag', 'hashtag', 'share', 'sharer', 'watch', 'posts', 'photo', 'photos', 'events', 'video',
  'videos', 'shorts', 'marketplace', 'groups', 'login', 'media', 'dialog', 'plugins', 'help', 'policies', 'privacy', 'gaming', 'search',
  'settings', 'public', 'people', 'pages', 'pg', 'profile', 'results', 'playlist', 'feed', 'pulse', 'jobs', 'learning', 'company', 'in',
  'school', 'showcase', 'c', 'channel', 'user', 'embed', 'live', 'trending', 'discover', 'music', 'ads', 'business', 'l', 'lm',
  'latest', 'me', 'web',
]);
// Sections that hold the account in the segment after them (exactly one more segment): [platform, section].
const SOCIAL_SECTIONS = new Map([
  ['linkedin.com', new Set(['company', 'in', 'school', 'showcase'])],
  ['youtube.com', new Set(['c', 'channel', 'user'])],
  ['facebook.com', new Set(['pg'])],
]);
const SOCIAL_REDIRECT_HOST_RE = /^lm?\.facebook\.com$/;

function socialPlatform(host) {
  for (const [domain, platform] of SOCIAL_PLATFORMS) {
    if (host === domain || host.endsWith(`.${domain}`)) return platform;
  }
  return '';
}

// Like normalizeSpace, but the case stays: a path on another host and a youtube channel id are case-sensitive.
function trimSpace(value) {
  return String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

function socialHandle(segment, { keepCase = false } = {}) {
  const handle = trimSpace(segment).replace(/^@+/, '').replace(/\.+$/, '');
  if (!SOCIAL_HANDLE_RE.test(handle)) return '';
  return keepCase ? handle : handle.toLowerCase();
}

/** An account kept under a section: 'in/kari', 'company/kari', 'channel/<id>'. Two sections are two different namespaces. */
function sectionHandle(section, segment, options) {
  const handle = socialHandle(segment, options);
  return handle ? `${section}/${handle}` : '';
}

function socialPathSegments(pathname) {
  return pathname.split('/').filter(Boolean).map((segment) => {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      decoded = segment;
    }
    return trimSpace(decoded);
  });
}

function socialDigits(segment) {
  return /^\d+$/.test(segment) ? segment : '';
}

/** The account a link names on a known platform, from the forms the allow-list recognises. Anything else is ''. */
function socialAccountIn(platform, segments, params) {
  const [first = '', second = '', third = ''] = segments;
  const lower = first.toLowerCase();
  if (!first) return '';
  if (platform === 'instagram.com') {
    if (SOCIAL_RESERVED.has(lower)) return '';
    return segments.length === 1 || (segments.length === 2 && isTab(platform, second, params)) ? socialHandle(first) : '';
  }
  if (platform === 'x.com') {
    if (SOCIAL_X_RESERVED.has(lower)) return '';
    return segments.length === 1 || (segments.length === 2 && isTab(platform, second, params)) ? socialHandle(first) : '';
  }
  if (platform === 'facebook.com') {
    if (lower === 'profile.php') return segments.length === 1 ? socialDigits(params.get('id') || '') : '';
    if (lower === 'people' || lower === 'pages') return segments.length === 3 ? socialDigits(third) : '';
    if (lower === 'p') {
      const id = segments.length === 2 ? /-(\d{5,})$/.exec(second) : null;
      return id ? id[1] : '';
    }
    if (lower === 'pg') return segments.length === 2 || (segments.length === 3 && isTab(platform, third, params)) ? socialHandle(second) : '';
    if (SOCIAL_RESERVED.has(lower) || lower.endsWith('.php')) return '';
    return segments.length === 1 || (segments.length === 2 && isTab(platform, second, params)) ? socialHandle(first) : '';
  }
  if (platform === 'linkedin.com' || platform === 'youtube.com') {
    // The section is part of the account: linkedin in/x and company/x, youtube @x, c/x and user/x are different accounts.
    // A youtube channel id is case-sensitive; every other handle is not.
    if (first.startsWith('@') && platform === 'youtube.com') {
      return segments.length === 1 || (segments.length === 2 && isTab(platform, second, params)) ? sectionHandle('@', first) : '';
    }
    if (!SOCIAL_SECTIONS.get(platform)?.has(lower) || segments.length < 2) return '';
    // The account is the section and the segment after it; a tab may follow (company/<x>/about, channel/<id>/videos).
    const profilePage = platform === 'linkedin.com' && lower === 'in' && segments.length >= 3 && segments.length <= 5 && LINKEDIN_PROFILE_PAGES.has(third.toLowerCase());
    if (segments.length !== 2 && !(segments.length === 3 && lower !== 'in' && isTab(platform, third, params)) && !profilePage) return '';
    return sectionHandle(lower, second, { keepCase: platform === 'youtube.com' && lower === 'channel' });
  }
  if (platform === 'tiktok.com') return first.startsWith('@') && segments.length === 1 ? socialHandle(first) : '';
  return '';
}

/**
 * The account a social-link value names: { platform, handle }. A bare handle ("kari.frisor", "@kari.frisor",
 * "Instagram: @kari.frisor") has no platform, unless a leading label names one ("Facebook: kari.frisor" is facebook.com).
 * A URL or a scheme-less host/path has the platform of its host. An account is recognised only in the forms the
 * allow-list knows per platform (see docs/contracts/client-profile.md); every other link on a known platform has
 * handle ''. On any other host the handle is the host (lower-case, without www.), the path (case kept, no trailing
 * slash) and the query.
 */
export function socialAccount(value) {
  const label = SOCIAL_LABEL_RE.exec(trimSpace(value));
  const labelPlatform = label ? socialFactPlatform(label[1].toLowerCase()) : '';
  const raw = trimSpace(value).replace(SOCIAL_LABEL_RE, '');
  if (!raw) return { platform: '', handle: '' };
  const bare = raw.replace(/^@+/, '').replace(/\.+$/, '');
  if (SOCIAL_HANDLE_RE.test(bare)) return { platform: labelPlatform, handle: bare.toLowerCase() };
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { platform: '', handle: '' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { platform: '', handle: '' };
  const host = url.hostname.toLowerCase();
  const platform = socialPlatform(host);
  // A link with a user name or password (a user name before the host looks like an email address) names no account.
  if (url.username || url.password) return { platform: platform || host.replace(/^www\./, ''), handle: '' };
  if (!platform) {
    const bareHost = host.replace(/^www\./, '');
    if (!bareHost.includes('.')) return { platform: '', handle: '' };
    return { platform: bareHost, handle: `${bareHost}${decodeSafe(url.pathname).replace(/\/+$/, '')}${url.search}${decodeSafe(url.hash)}` };
  }
  if (SOCIAL_REDIRECT_HOST_RE.test(host)) return { platform, handle: '' };
  if (platform === 'x.com' && !SOCIAL_X_HOSTS.has(host)) return { platform, handle: '' };
  return { platform, handle: socialAccountIn(platform, socialPathSegments(url.pathname), url.searchParams) };
}

function decodeSafe(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

// Parsed values are kept for the compare loops, so a value is parsed once, not once per pair. The memo lives for one
// buildProfile call only (both maps are cleared when it ends, also on a throw), so client text never stays in the
// heap between clients. Outside a call nothing is kept.
const accountMemo = new Map();
const tokenMemo = new Map();
let memoDepth = 0;
function memoized(map, key, make) {
  if (memoDepth === 0) return make(key);
  if (map.has(key)) return map.get(key);
  const value = make(key);
  map.set(key, value);
  return value;
}
/** The number of values the per-call memo holds. 0 outside a buildProfile call. */
export function profileMemoSize() {
  return accountMemo.size + tokenMemo.size;
}
function socialAccountCached(value) {
  return typeof value === 'string' ? memoized(accountMemo, value, socialAccount) : socialAccount(value);
}
function tokenSetCached(value) {
  return typeof value === 'string' ? memoized(tokenMemo, value, tokenSet) : tokenSet(value);
}

/**
 * Two social-link values name the same account when their text is equal, or when both name an account (a
 * non-empty handle), the handles are equal and the platforms are equal. An empty handle is never the same as
 * another account. A bare handle has no platform of its own: `platformA` and `platformB` (for example
 * 'instagram.com' for a value kept under socials.instagram) give it one. A bare handle with no known platform is
 * the same only as an equal bare handle.
 */
export function sameSocialAccount(a, b, platformA = '', platformB = '') {
  const left = trimSpace(a);
  if (left && left === trimSpace(b)) return true;
  const first = socialAccountCached(a);
  const second = socialAccountCached(b);
  if (!first.handle || !second.handle) return false;
  const firstPlatform = first.platform || platformA;
  const secondPlatform = second.platform || platformB;
  if (!first.platform && !second.platform) return first.handle === second.handle;
  if (firstPlatform !== secondPlatform) return false;
  // On youtube a bare handle (it has no '/', a section handle always has one) is the @handle; the other sections are their own namespaces.
  const onYoutube = firstPlatform === 'youtube.com';
  const firstHandle = onYoutube && !first.handle.includes('/') ? `@/${first.handle}` : first.handle;
  const secondHandle = onYoutube && !second.handle.includes('/') ? `@/${second.handle}` : second.handle;
  return firstHandle === secondHandle;
}

/** The platform a candidate's own fact path stands for (socials.instagram -> instagram.com), '' when it has none. */
function candidatePlatform(candidate) {
  const match = /^socials\.([a-z]+)$/.exec(candidate?.factPath || '');
  return match ? socialFactPlatform(match[1]) : '';
}

/** sameValue for two candidates of one field: a bare social handle takes the platform of its own fact path. */
function sameCandidate(path, a, b) {
  if (path === SOCIALS_PATH) return sameSocialAccount(a.value, b.value, candidatePlatform(a), candidatePlatform(b));
  return sameValue(path, a.value, b.value);
}

// A social link (business.socials) falls through to the word-Jaccard rule here, on purpose: the reject filter and the
// portal check in businessRef compare wording, so a rejected bare handle does not drop that handle on every platform
// (a bare handle has no platform) and a call handle that only names the portal's account in other words never
// replaces the portal value. Conflict decisions compare accounts through sameCandidate.
function sameValue(path, a, b) {
  if ((a && typeof a === 'object') || (b && typeof b === 'object')) return canonicalJson(a) === canonicalJson(b);
  if (isPhonePath(path)) {
    const left = phoneDigitsKey(a);
    const right = phoneDigitsKey(b);
    return left !== '' && left === right;
  }
  if (isEmailPath(path)) {
    const left = text(a).toLowerCase();
    const right = text(b).toLowerCase();
    return left !== '' && left === right;
  }
  if (path === 'website.domain.name') return normalizeDomainInput(a) === normalizeDomainInput(b) && normalizeDomainInput(a) !== '';
  if (path === 'website.goal.url') return text(a).replace(/\s+/g, '').replace(/\/+$/, '').toLowerCase() === text(b).replace(/\s+/g, '').replace(/\/+$/, '').toLowerCase();
  if (ENUM_FIELDS.has(path)) return text(a).toLowerCase() === text(b).toLowerCase();
  return jaccard(tokenSetCached(a), tokenSetCached(b)) >= JACCARD_MIN;
}

function rankOf(candidate, business) {
  if (candidate.kind === 'admin') return 100;
  if (candidate.kind === 'card' || candidate.kind === 'template') return 0;
  if (candidate.kind === 'client') {
    if (business) return 5;
    // domainSetup.domain outranks the bank website question (0.25) and stays under booker (0.5).
    if (candidate.tier === 'domain-setup') return 0.4;
    if (candidate.tier === 'domain-setup-bank') return 0.35;
    if (candidate.tier === 'portal-seed') return 0.2;
    return 0.25;
  }
  return PURPOSE_RANK[candidate.purpose] || 0;
}

function sortCandidates(list, business) {
  return [...list].sort((a, b) => rankOf(b, business) - rankOf(a, business) || compareByPrecedence(a, b));
}

function confidenceOf(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) return undefined;
  return number;
}

function meetingCandidate(item, sources, staff) {
  const purpose = PURPOSES.has(item.purpose) ? item.purpose : 'sales';
  const confidence = confidenceOf(item.confidence);
  return {
    value: text(item.value, 500),
    kind: 'transcript',
    purpose,
    meetingId: text(item.meetingId, 200),
    quote: text(item.quote, 400),
    speaker: speakerRole(item.speaker, staff, clientFirstNames(sources?.knownNames)),
    ...(confidence !== undefined ? { confidence } : {}),
    startedAt: item.startedAt || '',
    id: text(item.id, 80),
    factPath: item.path,
    setBy: meetingSetBy({ ...item, purpose }, sources),
    chunkSha: item.chunkSha,
    promptHash: item.promptHash,
  };
}

// Superseded facts stay candidates: reduce supersedes the losing side of a disagreement, and J-125 wants every
// disagreement as a conflict question. The builder ranks candidates itself, so the winner is unchanged, and a
// superseded duplicate with the same meaning agrees with its winner and raises nothing.
function activeFacts(items) {
  return (Array.isArray(items) ? items : []).filter((item) => item && item.type === 'fact');
}

function winnerLabel(candidate) {
  if (!candidate) return '';
  if (candidate.kind === 'admin') return 'admin';
  if (candidate.kind === 'client') return 'portal';
  if (candidate.kind === 'card') return 'card';
  if (candidate.kind === 'template') return 'template';
  return candidate.purpose || 'sales';
}

function candidateView(candidate) {
  const view = { value: candidate.value, kind: candidate.kind };
  if (PURPOSES.has(candidate.purpose)) view.purpose = candidate.purpose;
  if (candidate.meetingId) view.meetingId = candidate.meetingId;
  if (candidate.quote) view.quote = candidate.quote;
  if (candidate.speaker) view.speaker = candidate.speaker;
  if (candidate.confidence !== undefined) view.confidence = candidate.confidence;
  if (candidate.setBy && /^(ai:[a-z0-9-]+@[0-9a-f]{4,64}|admin:.+|client)$/.test(candidate.setBy)) view.setBy = candidate.setBy;
  return view;
}

function factSourceOf(candidate, review) {
  if (!candidate) return null;
  if (candidate.kind === 'admin') {
    const source = { kind: 'admin', status: 'accepted' };
    const by = text(review?.by || candidate.by, 120);
    if (by) source.reviewedBy = by;
    const at = text(review?.at || candidate.at, 40);
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at)) source.reviewedAt = at;
    return source;
  }
  if (candidate.kind === 'client') return { kind: 'client', status: 'client-confirmed' };
  if (candidate.kind === 'card' || candidate.kind === 'template') {
    const cap = Math.min(0.3, candidate.confidence ?? 0.3);
    return { kind: candidate.kind, status: 'proposed', confidence: cap };
  }
  const source = { kind: 'transcript', status: 'proposed', quoteVerified: true };
  if (candidate.quote) source.quote = candidate.quote;
  if (candidate.meetingId) source.meetingId = candidate.meetingId;
  if (PURPOSES.has(candidate.purpose)) source.purpose = candidate.purpose;
  if (candidate.speaker) source.speaker = candidate.speaker;
  if (candidate.confidence !== undefined) source.confidence = candidate.confidence;
  return source;
}

function displayValue(path, candidate) {
  if (!candidate) return undefined;
  if (path === 'website.domain.name') {
    const domain = normalizeDomainInput(candidate.value);
    return domain || undefined;
  }
  if (path === 'website.goal.category' || path === 'website.domain.ownership' || path === 'website.domain.setup') {
    const value = text(candidate.value).toLowerCase();
    return value || undefined;
  }
  const value = text(candidate.value, 500);
  return value || undefined;
}

function hasDisplay(value) {
  if (Array.isArray(value)) return true;
  return value !== undefined && value !== null && value !== '';
}

function reviewFor(reviews, path) {
  const review = reviews?.profile?.[path];
  return isPlainObject(review) ? review : null;
}

function dropRejected(candidates, path, review) {
  if (!review) return candidates;
  const rejected = [];
  if (review.status === 'rejected' && review.value !== undefined) rejected.push(review.value);
  // Values earlier rejects left out stay out (store: `rejected`, a list; one value in older entries).
  if ((review.status === 'accepted' || review.status === 'rejected') && review.rejected !== undefined) {
    rejected.push(...(Array.isArray(review.rejected) ? review.rejected : [review.rejected]));
  }
  if (!rejected.length) return candidates;
  return candidates.filter((candidate) => !rejected.some((value) => sameValue(path, candidate.value, value)));
}

/** sha256 of a profile value in the same normal form conflict detection uses (phone digits, lower-case email, domain). */
export function profileValueHash(path, value) {
  if (value === undefined || value === null || value === '') return '';
  let normal;
  if (typeof value === 'object') normal = canonicalJson(value);
  else if (isPhonePath(path)) normal = phoneDigitsKey(value) || normalizeSpace(value);
  else if (isEmailPath(path)) normal = text(value).toLowerCase();
  else if (path === 'website.domain.name') normal = normalizeDomainInput(value);
  else normal = normalizeSpace(value);
  return normal === '' ? '' : sha256(normal);
}

/** A value-less confirm holds while the current winner's value hash is the confirmed hash. */
function confirmHolds(review, path, value) {
  if (review?.status !== 'accepted' || review.value !== undefined) return false;
  const hash = text(review.confirmedHash);
  return SHA256_RE.test(hash) && profileValueHash(path, value) === hash;
}

function resolveBusinessRef(ref, facts, bank) {
  if (!isPlainObject(ref)) return undefined;
  if (typeof ref.ref === 'string') return getPath(facts, ref.ref.replace(/^facts\./, ''));
  if (typeof ref.kundedata === 'string') return bankPointValue(ref.kundedata, bank) || undefined;
  const out = {};
  for (const [key, inner] of Object.entries(ref)) {
    const value = resolveBusinessRef(inner, facts, bank);
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The value a profile field shows in a built brief: the website value, or what a business ref points
 * at (facts or Kundedata). A value-less confirm stores profileValueHash of this value.
 */
export function profileFieldValue(path, profile, facts, bank) {
  const field = text(path, 120);
  if (field.startsWith('website.')) return getPath(profile?.website, field.slice('website.'.length));
  if (field.startsWith('business.')) return resolveBusinessRef(profile?.business?.[field.slice('business.'.length)], facts, bank);
  return undefined;
}

/** The meeting a transcript candidate came from: its meetingId with its purpose (a meeting has one purpose). '' for other candidates. */
function meetingOf(candidate) {
  if (candidate?.kind !== 'transcript' || !candidate.meetingId) return '';
  return JSON.stringify([candidate.meetingId, candidate.purpose || '']);
}

/** True when the conflict decision treats two candidates as disagreeing: they differ, and on a free-text field they are not from one meeting. */
function candidatesDisagree(path, a, b, freeText) {
  const meeting = meetingOf(a);
  if (freeText && meeting && meeting === meetingOf(b)) return false;
  return !sameCandidate(path, a, b);
}

/**
 * The candidates a conflict question lists. Other fields: the winner, then the rest in rank order. A free-text field:
 * the winner first, then, in rank order, every other candidate whose value differs from all candidates listed so far
 * (a candidate that says the same as a listed one adds nothing). If no two listed candidates disagree the way the
 * decision judges it (two phrasings of one call do not disagree), the first pair the decision found in disagreement
 * is added, so the list always shows the calls that conflict. Such a pair can repeat a listed value once, from the
 * other call.
 */
function questionCandidates(path, winner, serious, freeText) {
  const rest = serious.filter((candidate) => candidate !== winner);
  if (!freeText) return [winner, ...rest].filter(Boolean);
  const listed = winner ? [winner] : [];
  for (const candidate of rest) {
    if (!listed.some((other) => sameCandidate(path, candidate, other))) listed.push(candidate);
  }
  const different = listed.some((a, i) => listed.slice(i + 1).some((b) => candidatesDisagree(path, a, b, freeText)));
  if (different) return listed;
  for (let i = 0; i < serious.length; i += 1) {
    for (let j = i + 1; j < serious.length; j += 1) {
      if (!candidatesDisagree(path, serious[i], serious[j], freeText)) continue;
      for (const candidate of [serious[i], serious[j]]) if (!listed.includes(candidate)) listed.push(candidate);
      return listed;
    }
  }
  return listed;
}

/**
 * Decides one scalar field. Returns { status, value, setBy, factSource, question }.
 * `business` selects portal-over-meeting precedence. On a free-text field two candidates from the same meeting
 * never make a conflict with each other; every other pair is compared with sameValue, as before.
 */
function decideScalar(path, candidates, review, sources, business) {
  let list = dropRejected(candidates, path, review);
  let closed = false;
  if (review?.status === 'accepted' && review.value !== undefined && text(review.value) !== '') {
    list = [{
      value: text(review.value, 500),
      kind: 'admin',
      by: review.by,
      at: review.at,
      id: 'admin',
      setBy: adminSetBy(review.by),
    }, ...list];
  }
  const ranked = sortCandidates(list, business);
  const winner = ranked[0] || null;
  // A value-less confirm closes the field only while the winner is still the confirmed value.
  const confirming = confirmHolds(review, path, displayValue(path, winner));
  if (confirming || list.some((candidate) => candidate.kind === 'admin')) closed = true;
  const serious = ranked.filter((candidate) => candidate.kind !== 'card' && candidate.kind !== 'template' && !candidate.seedOnly);
  const freeText = FREE_TEXT_PROFILE_PATHS.has(path);
  let conflict = false;
  if (!closed) {
    search: for (let i = 0; i < serious.length; i += 1) {
      for (let j = i + 1; j < serious.length; j += 1) {
        if (candidatesDisagree(path, serious[i], serious[j], freeText)) {
          conflict = true;
          break search;
        }
      }
    }
  }
  const value = displayValue(path, winner);
  const filled = hasDisplay(value);
  let setBy = '';
  if (filled && confirming) setBy = adminSetBy(review.by);
  else if (filled && winner?.kind === 'admin') setBy = adminSetBy(review?.by || winner.by);
  else if (filled && winner?.kind === 'client') setBy = 'client';
  else if (filled && winner?.kind === 'transcript') setBy = winner.setBy || meetingSetBy(winner, sources);
  const question = conflict ? {
    path,
    winner: winnerLabel(winner),
    candidates: questionCandidates(path, winner, serious, freeText).map(candidateView),
  } : null;
  return {
    status: conflict ? 'conflict' : filled ? 'filled' : 'open',
    value: filled ? value : undefined,
    setBy,
    factSource: filled ? factSourceOf(winner, review) : null,
    question,
    winner,
  };
}

export function slugRoute(title) {
  const slug = text(title).toLowerCase()
    .replace(/æ/g, 'ae')
    .replace(/ø/g, 'o')
    .replace(/å/g, 'a')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `/${slug}` : '/';
}

function editKind(directive) {
  const hay = `${directive.target?.sectionKind || ''} ${directive.target?.area || ''} ${directive.ask || ''}`;
  if (/\b(bilde|bilder|foto|video|logo|image|images|photo|photos)\b/i.test(hay)) return 'media';
  if (/\b(link|links|url|urls|lenke|lenker|href|knapp-href)\b/i.test(hay)) return 'link';
  const where = `${directive.target?.sectionKind || ''} ${directive.target?.area || ''}`;
  const onProduct = /\b(product|products|produkt|produkter)\b/i.test(where);
  if (/\b(product|products|produkt|produkter)\b/i.test(hay) || (onProduct && /\b(pris|priser|price)\b/i.test(hay))) return 'product';
  return 'text';
}

function activeDirectives(directives) {
  return (Array.isArray(directives) ? directives : []).filter((directive) => isPlainObject(directive) && directive.status !== 'superseded' && directive.status !== 'rejected');
}

/**
 * The route for a page named by a directive. When the name pass changed the directive's text, the route
 * is made from the text without the role words, so a person's name never turns into a route like /om-kunden.
 */
function pageRoute(directive, source, renamed) {
  const route = text(directive.target?.route, 200);
  if (route) return route;
  if (!(renamed instanceof Set) || !renamed.has(directive.id)) return slugRoute(source);
  return nameFreeRoute(source, directive.id);
}

/**
 * A route made from a title the name pass changed, without the role words. When a name was taken out
 * (or `always`), a short hash of the id is added, so the route never lands on an existing page such
 * as /om ("Om Torleif" -> /om-1a2b3c); an empty result becomes /side-<hash>.
 */
export function nameFreeRoute(source, id, { always = false } = {}) {
  const suffix = sha256(String(id || source)).slice(0, 6);
  const stripped = slugRoute(withoutRoleWords(source));
  if (stripped === '/') return `/side-${suffix}`;
  return always || stripped !== slugRoute(source) ? `${stripped}-${suffix}` : stripped;
}

function deriveLists(directives, renamed) {
  const sections = [];
  const important = [];
  const pagesNew = [];
  const edits = [];
  const seen = new Set();
  for (const directive of activeDirectives(directives)) {
    const scope = directive.target?.scope || 'section';
    const route = text(directive.target?.route, 200);
    const ask = text(directive.ask, 500);
    const area = text(directive.target?.area, 200);
    if (scope === 'section') {
      const action = directive.kind === 'remove' ? 'drop' : directive.kind === 'add' ? 'custom' : 'keep';
      sections.push({
        route: route || '/',
        sectionKind: text(directive.target?.sectionKind || area, 80),
        action,
        note: directive.kind === 'keep' ? '' : ask,
      });
    } else if (scope === 'page' && (directive.kind === 'keep' || directive.kind === 'change')) {
      const routeOf = pageRoute(directive, area.replace(/^page:/, '') || ask, renamed);
      if (!seen.has(routeOf)) {
        seen.add(routeOf);
        important.push(routeOf);
      }
    } else if (scope === 'page' && directive.kind === 'add') {
      const title = ask || area.replace(/^page:/, '');
      pagesNew.push({ title, route: pageRoute(directive, title, renamed), cloneFrom: '' });
    } else if (scope === 'element') {
      const edit = { kind: editKind(directive), target: area ? `${route || '/'} ${area}` : (route || '/'), ask };
      const mediaId = text(directive.mediaId || directive.target?.mediaId, 120);
      if (mediaId) edit.mediaId = mediaId;
      edits.push(edit);
    }
  }
  return { sections, important, pagesNew, edits };
}

function outOfScopeTexts(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const value = typeof item === 'string' ? text(item, 300) : text(item?.title || item?.detail, 300);
    if (value) out.push(value);
  }
  return out;
}

function listPathFacts(items, path) {
  return (Array.isArray(items) ? items : []).filter((item) => item && item.type === 'fact' && item.path === path && item.status !== 'superseded');
}

function meetingKey(item) {
  return text(item?.meetingId) || `${item?.purpose || ''}|${item?.startedAt || ''}`;
}

/** Transcript order: the extractor's ordinal, otherwise the order the items were given. */
function transcriptOrder(items) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ao = Number(a.item?.ordinal);
      const bo = Number(b.item?.ordinal);
      const aRank = Number.isFinite(ao) ? ao : a.index;
      const bRank = Number.isFinite(bo) ? bo : b.index;
      return aRank - bRank || a.index - b.index;
    })
    .map((row) => row.item);
}

function isSitePath(value) {
  return value.startsWith('/') && !value.startsWith('//') && !/\s/.test(value);
}

function navRow(item) {
  const label = text(item?.value ?? item?.label, 120);
  if (!label) return null;
  const row = { label };
  const route = text(item?.route, 200);
  if (route && !isSitePath(route)) return null;
  if (route) row.route = route;
  const parent = text(item?.parent, 200);
  if (parent) row.parent = parent;
  return row;
}

/**
 * Nav from the highest-ranked meeting that stated menu items, in transcript order.
 * Returns { rows, winner }.
 */
function navFromFacts(items) {
  const facts = listPathFacts(items, 'website.routing.nav').filter((item) => text(item.value));
  if (!facts.length) return { rows: [], winner: null };
  const winner = [...facts].sort(compareByPrecedence)[0];
  const key = meetingKey(winner);
  const rows = transcriptOrder(facts.filter((item) => meetingKey(item) === key)).map(navRow).filter(Boolean);
  return { rows, winner };
}

/** Project texts first, then active fact values. Same text after case and whitespace folding is kept once. */
function unionScope(texts, facts) {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    const clean = text(value, 300);
    const key = normalizeSpace(clean);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const value of texts) push(value);
  for (const item of transcriptOrder(facts)) push(item.value);
  return out;
}

function factListProvenance(item, sources, staff) {
  if (!item) return null;
  const candidate = meetingCandidate(item, sources, staff);
  return { setBy: candidate.setBy, factSource: factSourceOf(candidate) };
}

function topOf(directives, pred, sources) {
  const rows = activeDirectives(directives).filter(pred);
  if (!rows.length) return null;
  const ranked = rows.map((directive) => ({
    directive,
    purpose: directive.source || directive.purpose,
    startedAt: directive.startedAt || '',
    confidence: Number(directive.confidence) || 0,
    id: directive.id || '',
  }));
  ranked.sort(compareByPrecedence);
  const winner = ranked[0].directive;
  return {
    setBy: meetingSetBy({ purpose: winner.source || winner.purpose, chunkSha: winner.chunkSha, promptHash: sources?.promptHash, id: winner.id, quote: winner.quote }, sources),
    factSource: factSourceOf({
      kind: 'transcript',
      purpose: PURPOSES.has(winner.source) ? winner.source : undefined,
      meetingId: text(winner.meetingId, 200),
      quote: text(winner.quote, 400),
      speaker: winner.speaker,
      confidence: confidenceOf(winner.confidence),
    }),
  };
}

function cleanNav(value) {
  if (!Array.isArray(value)) return null;
  return value.map((item) => {
    if (!isPlainObject(item)) return null;
    const row = { label: text(item.label, 120), route: text(item.route, 200) };
    if (!row.label || !row.route) return null;
    const parent = text(item.parent, 200);
    if (parent) row.parent = parent;
    return row;
  }).filter(Boolean);
}

function listDecision(path, derived, sourced, review, provenance) {
  if (review?.status === 'none') {
    return { status: 'filled', value: [], setBy: adminSetBy(review.by), factSource: factSourceOf({ kind: 'admin' }, review) };
  }
  if (review?.status === 'accepted' && Array.isArray(review.value)) {
    const value = path === 'website.routing.nav' ? (cleanNav(review.value) || []) : review.value;
    return { status: 'filled', value, setBy: adminSetBy(review.by), factSource: factSourceOf({ kind: 'admin' }, review) };
  }
  if (!sourced || !derived.length) return { status: 'open', value: undefined, setBy: '', factSource: null };
  return {
    status: 'filled',
    value: derived,
    setBy: provenance?.setBy || '',
    factSource: provenance?.factSource || null,
  };
}

export function websiteSeeds(bank) {
  const seeds = [];
  const push = (path, value, kind, { idSuffix = '', seedOnly = false } = {}) => {
    const clean = text(value, 500);
    if (!clean) return;
    seeds.push({
      path,
      value: clean,
      kind,
      id: `${kind}:${path}${idSuffix}`,
      speaker: 'unknown',
      ...(seedOnly ? { seedOnly: true, tier: 'portal-seed' } : {}),
      ...(kind === 'template' || kind === 'card' ? { confidence: 0.3 } : { setBy: 'client' }),
    });
  };
  push('website.goal.text', bank?.websiteCreatorQuestions?.mainCtaText, 'client');
  push('website.goal.url', bank?.websiteCreatorQuestions?.mainCtaUrl, 'client');
  // The business card's goal is a portal seed: it fills goal.text when nothing else does, ranks under
  // the CTA question and never raises a conflict.
  push('website.goal.text', bank?.businessCard?.websiteGoal, 'client', { idSuffix: ':businessCard.websiteGoal', seedOnly: true });
  const category = text(bank?.websiteCreatorQuestions?.primaryAction, 80).toLowerCase();
  if (GOAL_CATEGORIES.has(category)) push('website.goal.category', category, 'client');
  const domain = kundedataDomain(bank);
  if (text(domain)) seeds.push({ path: 'website.domain.name', value: text(domain), kind: 'client', tier: 'portal', id: 'portal:domain', setBy: 'client' });
  return seeds;
}

function domainSetupSources(client, bank) {
  const fromClient = isPlainObject(client?.domainSetup) ? normalizeDomainSetup(client.domainSetup) : null;
  const fromBank = isPlainObject(bank?.domainSetup) ? normalizeDomainSetup(bank.domainSetup) : null;
  const setups = [];
  if (fromClient && (fromClient.domain || fromClient.ownership || fromClient.status)) setups.push({ setup: fromClient, tier: 'domain-setup' });
  if (fromBank && (fromBank.domain || fromBank.ownership || fromBank.status)) {
    const same = fromClient && fromClient.domain === fromBank.domain && fromClient.ownership === fromBank.ownership && fromClient.status === fromBank.status;
    if (!same) setups.push({ setup: fromBank, tier: 'domain-setup-bank' });
  }
  return setups;
}

/** Comparison keys for card phones, the MyPhoner number and contact-person phones. `extra` is already keys. */
export function phoneBlockKeysFrom(client, extra = []) {
  const raw = [
    client?.contactPhone,
    client?.phone,
    client?.myphonerPhone,
    client?.myphoner?.latestCallDestinationNumber,
  ];
  for (const person of Array.isArray(client?.contactPersons) ? client.contactPersons : []) raw.push(person?.phone);
  for (const key of Array.isArray(extra) ? extra : []) raw.push(key);
  return [...new Set(raw.map(phoneDigitsKey).filter(Boolean))];
}

const LINK_RE = /^\s*(tel|mailto|sms|callto):/i;
// A link that calls or messages a number: tel:, sms:, WhatsApp (wa.me, whatsapp.com, whatsapp:).
const PHONE_LINK_RE = /^\s*(tel|sms|callto|whatsapp):|wa\.me\/|whatsapp\.com/i;
// Link-like fact paths: a blocked number inside them drops the meeting fact (the number pass in free text does not touch them).
const LINK_FACT_PATHS = new Set(['contact.email', 'website.goal.url', 'website.domain.name', 'content.reuseOldSite', 'importantLinks']);

function isLinkFactPath(path) {
  return LINK_FACT_PATHS.has(path) || String(path || '').startsWith('socials.');
}

/**
 * Card, MyPhoner and booker phone/email values never become contact facts, and a tel:/mailto:/sms: or
 * WhatsApp goal link (or a WhatsApp/sms important link) from a booker meeting is never used. Any link
 * fact (goal link, important link, socials, email, domain) holding a blocked number is dropped. A meeting phone (or tel: goal link) is blocked when
 * any of its digit runs is a blocked number, when a blocked key is inside its digits, or when the list
 * holds '*' (the internal store could not be read). Kundedata (kind client) and admin values are kept.
 * `extraKeys` are normalized keys (internal call number and stored contact phones), never raw numbers.
 */
export function blockedContactFact(item, client, extraKeys) {
  const path = item?.path;
  if (!item || typeof path !== 'string') return false;
  const raw = String(item.value ?? '');
  const phoneLink = (path === 'website.goal.url' || path === 'importantLinks') && PHONE_LINK_RE.test(raw);
  const goalLink = path === 'website.goal.url' && (LINK_RE.test(raw) || phoneLink);
  const contact = path === 'contact.phone' || path === 'contact.email';
  if (!contact && !isLinkFactPath(path)) return false;
  const kind = item.kind || item.sourceKind;
  if (kind === 'client' || kind === 'admin') return false;
  if ((contact || goalLink || phoneLink) && (item.purpose === 'booker' || kind === 'card' || kind === 'template')) return true;
  const all = Array.isArray(extraKeys) && extraKeys.includes('*');
  if (path === 'contact.phone' && all) return true;
  const keys = phoneBlockKeysFrom(client, extraKeys);
  const withStar = all && (path === 'contact.phone' || goalLink || phoneLink) ? ['*', ...keys] : keys;
  return phoneValueBlocked(raw, withStar);
}

function factRejected(item, reviews) {
  const facts = reviews?.facts;
  if (!isPlainObject(facts) || !item) return false;
  if (item.id && facts[item.id]?.status === 'rejected') return true;
  const review = item.path ? facts[item.path] : null;
  if (review?.status !== 'rejected') return false;
  if (review.value === undefined) return true;
  return sameValue(item.path, item.value, review.value);
}

function meetingCandidatesFor(items, path, sources, staff, client, reviews) {
  return activeFacts(items)
    .filter((item) => item.path === path && item.kind !== 'card' && item.kind !== 'template' && item.sourceKind !== 'card' && item.sourceKind !== 'template')
    .filter((item) => !factRejected(item, reviews))
    .filter((item) => !blockedContactFact(item, client, sources?.phoneBlockKeys))
    .map((item) => meetingCandidate(item, sources, staff))
    .filter((candidate) => candidate.value);
}

function seedCandidatesFor(items, path, client, sources, reviews) {
  return activeFacts(items)
    .filter((item) => item.path === path && (item.kind === 'card' || item.kind === 'template' || item.sourceKind === 'card' || item.sourceKind === 'template'))
    .filter((item) => !factRejected(item, reviews))
    .filter((item) => !blockedContactFact(item, client, sources?.phoneBlockKeys))
    .map((item) => ({
      value: text(item.value, 500),
      kind: item.kind === 'template' || item.sourceKind === 'template' ? 'template' : 'card',
      id: text(item.id, 80) || `seed:${path}`,
      confidence: Math.min(0.3, confidenceOf(item.confidence) ?? 0.3),
      quote: text(item.quote, 400),
    }))
    .filter((candidate) => candidate.value);
}

function businessGroups(spec, items, bank, sources, staff, client, reviews) {
  const groups = [];
  const pairedPoints = new Set(spec.pairs.map((row) => row[1]));
  const pairedFacts = new Set(spec.pairs.map((row) => row[0]));
  for (const [factPath, pointId] of spec.pairs) {
    const meetings = meetingCandidatesFor(items, factPath, sources, staff, client, reviews);
    const portalValue = bankPointValue(pointId, bank);
    const candidates = [...meetings];
    if (portalValue) candidates.push({ value: portalValue, kind: 'client', id: `portal:${pointId}`, pointId, factPath, setBy: 'client' });
    if (candidates.length) groups.push(candidates);
  }
  for (const pointId of spec.points) {
    if (pairedPoints.has(pointId)) continue;
    const portalValue = bankPointValue(pointId, bank);
    if (portalValue) groups.push([{ value: portalValue, kind: 'client', id: `portal:${pointId}`, pointId, setBy: 'client' }]);
  }
  for (const factPath of spec.facts) {
    if (pairedFacts.has(factPath)) continue;
    const meetings = meetingCandidatesFor(items, factPath, sources, staff, client, reviews);
    if (meetings.length) groups.push(meetings);
  }
  return groups;
}

function mergedQuestion(path, winner, questions) {
  if (questions.length === 1) return { ...questions[0], path, winner: winnerLabel(winner) };
  const seen = new Set();
  const candidates = [];
  const push = (candidate) => {
    if (!candidate || candidate.value === undefined) return;
    const key = `${candidate.kind}|${candidate.purpose || ''}|${typeof candidate.value === 'string' ? candidate.value : canonicalJson(candidate.value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };
  push(candidateView(winner));
  for (const question of questions) for (const candidate of question.candidates || []) push(candidate);
  return { path, winner: winnerLabel(winner), candidates };
}

/**
 * @param {object} input
 * @param {object[]} input.items reduced extraction items
 * @param {object} input.facts brief facts after reviews
 * @param {object} input.factSources fact provenance. Website sources are rebuilt; `language` counts only when this map has an entry.
 * @param {object[]} input.directives assembled directives
 * @param {object[]} input.outOfScope brief out-of-scope rows
 * @param {object} input.client sales client
 * @param {object} input.sources gatherBriefSources result (bank, staff, promptHash)
 * @param {object} input.reviews stored reviews, including reviews.profile
 * @param {Set<string>} [input.renamed] ids of directives whose text the name pass changed
 */
export function buildProfile(input) {
  memoDepth += 1;
  try {
    return buildProfileUncached(input);
  } finally {
    memoDepth -= 1;
    if (memoDepth === 0) {
      accountMemo.clear();
      tokenMemo.clear();
    }
  }
}

function buildProfileUncached({ items = [], facts = {}, factSources: carriedSources = {}, directives = [], outOfScope = undefined, client = {}, sources = {}, reviews = {}, renamed = null } = {}) {
  const staff = sources?.staff;
  const bank = sources?.bank && typeof sources.bank === 'object' ? sources.bank : {};
  const paths = profileFieldPaths();
  const fieldStatus = {};
  const setBy = {};
  const factSources = {};
  const openQuestions = [];
  const website = {};
  const business = {};

  const seeds = websiteSeeds(bank);
  const setups = domainSetupSources(client, bank);
  const directivesGiven = Array.isArray(directives);
  const derived = deriveLists(directivesGiven ? directives : [], renamed);
  const scopeGiven = Array.isArray(outOfScope);
  const scopeTexts = scopeGiven ? outOfScopeTexts(outOfScope) : [];
  const scopeFacts = listPathFacts(items, 'website.outOfScope').filter((item) => text(item.value));
  const scopeUnion = unionScope(scopeTexts, scopeFacts);
  const scopeProvenance = scopeFacts.length
    ? factListProvenance([...scopeFacts].sort(compareByPrecedence)[0], sources, staff)
    : scopeTexts.length
      // Out-of-scope rows come from the workshop project document, written from the meetings: meeting text
      // (kind plan), never Kundedata, so the name and number passes treat them like any meeting text.
      ? { setBy: meetingSetBy({ purpose: 'workshop', id: `project:${scopeTexts.join('\n')}` }, {}), factSource: { kind: 'plan', status: 'proposed' } }
      : null;
  const nav = navFromFacts(items);
  const navProvenance = nav.winner ? factListProvenance(nav.winner, sources, staff) : null;

  const scalarPaths = [
    'website.goal.category',
    'website.goal.text',
    'website.goal.url',
    'website.domain.name',
    'website.domain.ownership',
    'website.domain.setup',
  ];

  for (const path of scalarPaths) {
    const setupReview = path === 'website.domain.setup' ? reviewFor(reviews, path) : null;
    if (setupReview?.status === 'accepted' && setupReview.value !== undefined && text(setupReview.value) === '') {
      // "ikke startet" counts as filled only once an admin confirms the empty setup.
      fieldStatus[path] = 'filled';
      putPath(website, 'domain.setup', '');
      setBy[path] = adminSetBy(setupReview.by);
      factSources[path] = factSourceOf({ kind: 'admin', by: setupReview.by, at: setupReview.at }, setupReview);
      continue;
    }
    const candidates = [
      ...meetingCandidatesFor(items, path, sources, staff, client, reviews),
      ...seedCandidatesFor(items, path, client, sources, reviews),
      ...seeds.filter((seed) => seed.path === path),
    ].filter((candidate) => enumAllows(path, candidate.value));
    if (path === 'website.domain.name' || path === 'website.domain.ownership' || path === 'website.domain.setup') {
      for (const row of setups) {
        if (path === 'website.domain.name' && row.setup.domain) {
          candidates.push({ value: row.setup.domain, kind: 'client', tier: row.tier, id: `${row.tier}:name`, setBy: 'client' });
        }
        if (path === 'website.domain.ownership' && (row.setup.ownership === 'owned' || row.setup.ownership === 'buy')) {
          candidates.push({ value: row.setup.ownership, kind: 'client', tier: row.tier, id: `${row.tier}:ownership`, setBy: 'client' });
        }
        if (path === 'website.domain.setup' && SETUP_VALUES.has(row.setup.status)) {
          candidates.push({ value: row.setup.status, kind: 'client', tier: row.tier, id: `${row.tier}:setup`, setBy: 'client' });
        }
      }
    }
    const decision = decideScalar(path, candidates, reviewFor(reviews, path), sources, false);
    // Never a value outside the schema's list (the brief must always validate): the field stays open.
    if (decision.value !== undefined && !enumAllows(path, decision.value)) {
      fieldStatus[path] = 'open';
      continue;
    }
    fieldStatus[path] = decision.status;
    if (decision.value !== undefined) putPath(website, path.slice('website.'.length), decision.value);
    if (decision.setBy) setBy[path] = decision.setBy;
    if (decision.factSource) factSources[path] = decision.factSource;
    if (decision.question) openQuestions.push(decision.question);
  }

  const sectionProv = topOf(directives, (directive) => (directive.target?.scope || 'section') === 'section', sources);
  const importantProv = topOf(directives, (directive) => directive.target?.scope === 'page' && (directive.kind === 'keep' || directive.kind === 'change'), sources);
  const newProv = topOf(directives, (directive) => directive.target?.scope === 'page' && directive.kind === 'add', sources);
  const editProv = topOf(directives, (directive) => directive.target?.scope === 'element', sources);
  const lists = {
    'website.sections': listDecision('website.sections', derived.sections, directivesGiven, reviewFor(reviews, 'website.sections'), sectionProv),
    'website.pages.important': listDecision('website.pages.important', derived.important, directivesGiven, reviewFor(reviews, 'website.pages.important'), importantProv),
    'website.pages.new': listDecision('website.pages.new', derived.pagesNew, directivesGiven, reviewFor(reviews, 'website.pages.new'), newProv),
    'website.routing.nav': listDecision('website.routing.nav', nav.rows, nav.rows.length > 0, reviewFor(reviews, 'website.routing.nav'), navProvenance),
    'website.edits': listDecision('website.edits', derived.edits, directivesGiven, reviewFor(reviews, 'website.edits'), editProv),
    'website.outOfScope': listDecision('website.outOfScope', scopeUnion, scopeGiven || scopeFacts.length > 0, reviewFor(reviews, 'website.outOfScope'), scopeProvenance),
  };
  if (lists['website.sections'].value) website.sections = lists['website.sections'].value;
  if (lists['website.pages.important'].value || lists['website.pages.new'].value) {
    website.pages = {};
    if (lists['website.pages.important'].value) website.pages.important = lists['website.pages.important'].value;
    if (lists['website.pages.new'].value) website.pages.new = lists['website.pages.new'].value;
  }
  if (lists['website.routing.nav'].value) website.routing = { nav: lists['website.routing.nav'].value };
  if (lists['website.edits'].value) website.edits = lists['website.edits'].value;
  if (lists['website.outOfScope'].value) website.outOfScope = lists['website.outOfScope'].value;
  for (const [path, decision] of Object.entries(lists)) {
    fieldStatus[path] = decision.status;
    if (decision.setBy) setBy[path] = decision.setBy;
    if (decision.factSource) factSources[path] = decision.factSource;
  }

  for (const spec of BUSINESS) {
    const path = `business.${spec.field}`;
    const review = reviewFor(reviews, path);
    const factPath = pairedBusinessFactPath(path);
    const factReview = factPath && isPlainObject(reviews?.facts?.[factPath]) ? reviews.facts[factPath] : null;
    const factWins = Boolean(factReview?.status === 'accepted' && factReview.value !== undefined);
    const groups = businessGroups(spec, items, bank, sources, staff, client, reviews);
    const portals = [];
    for (const pointId of spec.points) {
      const value = bankPointValue(pointId, bank);
      if (value) portals.push({ value, kind: 'client', id: `portal:${pointId}`, pointId, setBy: 'client' });
    }
    // A value-less confirm is checked once below, on the value the business ref resolves to.
    const profileReview = review?.status === 'accepted' ? null : review;
    const decisions = groups.map((candidates) => decideScalar(path, dropRejected(candidates, path, review), profileReview, sources, true));
    let status = 'open';
    let setByValue = '';
    let winner = null;
    const questions = [];
    if (factWins) {
      status = 'filled';
      setByValue = adminSetBy(factReview.by);
      winner = { kind: 'admin', by: factReview.by, value: factReview.value };
    } else {
      for (const decision of decisions) {
        if (decision.status === 'conflict') {
          status = 'conflict';
          if (decision.question) questions.push(decision.question);
          if (!winner || rankOf(decision.winner, true) >= rankOf(winner, true)) winner = decision.winner;
        } else if (decision.status === 'filled' && status !== 'conflict') {
          status = 'filled';
          if (!winner || rankOf(decision.winner, true) >= rankOf(winner, true)) {
            winner = decision.winner;
            setByValue = decision.setBy;
          }
        }
      }
      if (status === 'conflict' && winner) {
        setByValue = winner.kind === 'client' ? 'client' : winner.kind === 'admin' ? adminSetBy(winner.by) : (winner.setBy || '');
      }
    }
    const ref = businessRef(spec, facts, portals, winner, path, { carried: carriedSources, pinned: factWins ? factPath : '' });
    if (factWins && !ref) {
      status = 'open';
      setByValue = '';
      winner = null;
    }
    if (ref) business[spec.field] = ref;
    if (ref && status === 'open') status = 'filled';
    if (ref && !factWins && confirmHolds(review, path, resolveBusinessRef(ref, facts, bank))) {
      status = 'filled';
      setByValue = adminSetBy(review.by);
      questions.length = 0;
    }
    const answered = ref || status === 'conflict';
    fieldStatus[path] = answered ? status : 'open';
    if ((status === 'filled' || status === 'conflict') && setByValue && answered) setBy[path] = setByValue;
    if (status === 'conflict' && questions.length) openQuestions.push(mergedQuestion(path, winner, questions));
  }

  for (const path of paths) if (!fieldStatus[path]) fieldStatus[path] = 'open';

  const orderedStatus = {};
  const orderedSetBy = {};
  const orderedSources = {};
  for (const path of paths) {
    orderedStatus[path] = fieldStatus[path];
    if (setBy[path]) orderedSetBy[path] = setBy[path];
    if (factSources[path]) orderedSources[path] = factSources[path];
  }
  openQuestions.sort((a, b) => a.path.localeCompare(b.path));

  return {
    schema: PROFILE_SCHEMA,
    website,
    business,
    fieldStatus: orderedStatus,
    setBy: orderedSetBy,
    factSources: orderedSources,
    openQuestions,
  };
}

function factPresent(value) {
  if (typeof value === 'boolean') return true;
  return text(value, 500) !== '';
}

function languageCarried(carried) {
  return Boolean(carried && typeof carried.language === 'object' && carried.language);
}

function businessRef(spec, facts, portals, winner, path, { carried = {}, pinned = '' } = {}) {
  const portalByPoint = new Map(portals.map((portal) => [portal.pointId, portal]));
  const checkPortal = !winner || winner.kind === 'client' || winner.kind === 'admin';
  const picked = [];
  for (const factPath of spec.facts) {
    if (factPath === 'language' && !languageCarried(carried)) continue;
    const raw = getPath(facts, factPath);
    if (!factPresent(raw)) continue;
    if (checkPortal && factPath !== pinned) {
      const pair = spec.pairs.find((row) => row[0] === factPath);
      const portal = pair ? portalByPoint.get(pair[1]) : null;
      const value = typeof raw === 'boolean' ? raw : text(raw, 500);
      // A call fact may stand in for the portal value only if it is worded like it and, on socials, names the same account.
      // So a call handle that merely has the same words (kari_frisor for kari.frisor) never replaces the Kundedata value.
      if (portal) {
        const platform = factPath.startsWith('socials.') ? socialFactPlatform(factPath.slice('socials.'.length)) : '';
        if (!sameValue(path, value, portal.value)) continue;
        if (path === SOCIALS_PATH && !sameSocialAccount(value, portal.value, platform, platform)) continue;
      }
    }
    picked.push(factPath);
  }
  // An address is never only its visibility or service area: without address or town those refs are not emitted.
  if (spec.field === 'address' && !picked.some((factPath) => factPath === 'contact.address' || factPath === 'contact.town')) picked.length = 0;
  if (MULTI_REF.has(spec.field) && picked.length > 1) {
    const out = {};
    for (const factPath of picked) out[factPath.split('.').pop()] = { ref: `facts.${factPath}` };
    return out;
  }
  if (picked.length) return { ref: `facts.${picked[0]}` };
  if (portals[0]) return { kundedata: portals[0].pointId };
  if (winner?.kind === 'admin') return null;
  return null;
}
