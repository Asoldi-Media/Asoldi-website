import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { getPublicSalesPreviewUrl } from './sales-preview-import.js';
import {
  calendarDurationForMode,
  CLIENT_MEETING_DURATION_MINUTES,
} from './sales-meeting-duration.js';
import { isPersonAsoldiMailbox } from './sales-sender.js';
import { salesInboxMeetLink } from './sales-calendar-owner.js';
import { asoldiUnsubscribeUrl, renderAsoldiUnsubscribePage } from './asoldi-unsubscribe.js';
import {
  renderBrandedSalesEmailHtml,
  renderResponsiveSalesEmailHtml,
  renderSalesEmailDocument,
  renderSalesEmailPreviewIndex,
} from './sales-email-layout.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EMAIL_ASSET_DIR = join(__dirname, '..', 'public', 'email', 'sales');
const SITE_URL = 'https://asoldi.com';
export const SALES_EMAIL_FROM = 'Asoldi <contact@asoldi.com>';

export function resolveSalesEmailFrom() {
  return sanitize(process.env.RESEND_FROM)
    || sanitize(process.env.SMTP_FROM)
    || SALES_EMAIL_FROM;
}
const SIGNER_NAME = 'Mvh Damian fra Asoldi.com';
const SIGNER_EMAIL = 'damian@asoldi.com';
const SIGNER_PHONE = '+47 48 33 91 91';

const FOOTER_LINKS = {
  facebook: 'https://www.facebook.com/people/Asoldi-markedsf%C3%B8ring/61568284364048/',
  instagram: 'https://www.instagram.com/asoldimedia/',
  youtube: 'https://www.youtube.com/@AsoldiMedia',
  vilkar: `${SITE_URL}/vilkar`,
  personvern: `${SITE_URL}/personvern`,
  databehandleravtale: `${SITE_URL}/databehandleravtale`,
  kontakt: `${SITE_URL}/booking`,
  mail: 'mailto:kontakt@asoldi.com',
};

const ASSET_FILES = {
  heroDesktop: { file: 'hero-banner.jpg', cid: 'asoldi-hero-desktop', type: 'image/jpeg' },
  heroMobile: { file: 'hero-mobile.jpg', cid: 'asoldi-hero-mobile', type: 'image/jpeg' },
  envelope: { file: 'envelope.png', cid: 'asoldi-envelope', type: 'image/png' },
  logoMark: { file: 'logo-mark.png', cid: 'asoldi-logo-mark', type: 'image/png' },
  logoMarkOrange: { file: 'logo-mark-orange.png', cid: 'asoldi-logo-mark-orange', type: 'image/png' },
  facebook: { file: 'icon-facebook.png', cid: 'asoldi-icon-facebook', type: 'image/png' },
  instagram: { file: 'icon-instagram.png', cid: 'asoldi-icon-instagram', type: 'image/png' },
  youtube: { file: 'icon-youtube.png', cid: 'asoldi-icon-youtube', type: 'image/png' },
  avatarBlank: { file: 'avatar-blank.png', cid: 'asoldi-avatar-blank', type: 'image/png' },
  reviewAvatar: { file: 'christopher.png', cid: 'asoldi-review-avatar', type: 'image/png' },
  customersBadge: { file: 'customers-badge.png', cid: 'asoldi-customers-badge', type: 'image/png' },
};

function sanitize(value = '') {
  return String(value ?? '').trim();
}

function escapeHtml(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeIcsText(value = '') {
  return sanitize(value)
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function escapeIcsParam(value = '') {
  return sanitize(value)
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, ' ')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/:/g, '\\:');
}

function formatOrgNumberForEmail(value = '') {
  const digits = sanitize(value).replace(/\D+/g, '');
  if (digits.length !== 9) return sanitize(value);
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
}

function isEmail(value = '') {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sanitize(value));
}

function extractFirstName(name = '') {
  const clean = sanitize(name);
  if (!clean) return 'der';
  return clean.split(/\s+/)[0] || 'der';
}

function signerFirstName(sender = {}) {
  if (sanitize(sender?.name)) return sanitize(sender.name);
  const full = sanitize(sender?.fullName);
  if (full) return full.split(/\s+/)[0];
  return 'Damian';
}

/** Meet host must be the sales rep's Google mailbox. Never contact@ / branded From. */
export function resolveSalesMeetingOrganizerEmail({
  calendar = {},
  organizerEmail = '',
  sender = {},
} = {}) {
  const candidates = [
    organizerEmail,
    calendar?.organizerEmail,
    calendar?.googleEmail,
    sender?.googleEmail,
    sender?.fromEmail,
  ];
  for (const value of candidates) {
    const email = sanitize(value).toLowerCase();
    if (isEmail(email) && isPersonAsoldiMailbox(email)) return email;
  }
  return '';
}

function osloDate(iso) {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

export function formatMeetingDate(iso) {
  const d = osloDate(iso);
  if (!d) return 'Avtales nærmere';
  return d.toLocaleString('nb-NO', {
    dateStyle: 'full',
    timeStyle: 'short',
    timeZone: 'Europe/Oslo',
  });
}

function formatMeetingSlot(iso) {
  const d = osloDate(iso);
  if (!d) return 'avtalt tid';
  const weekday = d.toLocaleDateString('nb-NO', { weekday: 'long', timeZone: 'Europe/Oslo' });
  const day = d.toLocaleDateString('nb-NO', { day: 'numeric', timeZone: 'Europe/Oslo' }).replace(/\./g, '');
  const month = d.toLocaleDateString('nb-NO', { month: 'short', timeZone: 'Europe/Oslo' }).replace(/\./g, '');
  const time = d.toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Oslo' });
  return `${weekday} ${day}. ${month} kl ${time}`;
}

function formatMeetingShort(iso) {
  const d = osloDate(iso);
  if (!d) return 'avtalt tid';
  const date = d.toLocaleDateString('nb-NO', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    timeZone: 'Europe/Oslo',
  });
  const time = d.toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Oslo' });
  return `${date} kl ${time}`;
}

function formatIcsDate(iso) {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function isInPerson(client) {
  return sanitize(client?.meetingMode) === 'in-person';
}

export function normalizeSalesReminderKind(kind = '') {
  const raw = sanitize(kind).toLowerCase();
  if (raw === '1h' || raw === 'reminder-1h' || raw === '1-hour' || raw === '1hour') return '1h';
  if (raw === '3d' || raw === 'reminder-3d' || raw === '3-day' || raw === '3days' || raw === '72h') return '3d';
  return '24h';
}

function reminderHorizon(kind = '24h') {
  if (kind === '1h') return 'om 1 time';
  if (kind === '3d') return 'om 3 dager';
  return 'om 24 timer';
}

function reminderTitle(kind = '24h', inPerson = false) {
  if (kind === '1h') return 'Møtet starter om 1 time';
  if (kind === '3d') return inPerson ? 'Fysisk møte om 3 dager' : 'Online møte om 3 dager';
  return 'Gleder oss til møtet';
}

function buildMapsUrl(client) {
  if (!isInPerson(client)) return '';
  const query = sanitize(client?.meetingPlace);
  if (!query) return '';
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

function isRealMeetLink(value = '') {
  const url = sanitize(value);
  if (!/^https:\/\/meet\.google\.com\//i.test(url)) return false;
  if (/asoldi-(sim|email)-test|lookup\/asoldi/i.test(url)) return false;
  return /meet\.google\.com\/[a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3}/i.test(url);
}

function normalizeWorkshopFormat(value = '') {
  const raw = sanitize(value).toLowerCase();
  if (raw === 'sms-ring' || raw === 'sms' || raw === 'ring' || raw === 'smsring' || raw === 'sms/ring') {
    return 'sms-ring';
  }
  return 'mote';
}

/** Workshop clock only. Never meetingAt or the offer start date. */
export function resolveWorkshopDueAt(client = {}, options = {}) {
  return sanitize(options?.workshop?.dueAt)
    || sanitize(options?.workshop?.at)
    || sanitize(client?.workshopAction?.dueAt);
}

function resolveWorkshopMeetLink(client = {}, options = {}) {
  const fromOptions = sanitize(options?.workshop?.meetLink);
  if (fromOptions) return fromOptions;
  return sanitize(client?.workshopAction?.meetLink)
    || sanitize(client?.workshopAction?.calendar?.meetLink);
}

function resolveWorkshopFormat(client = {}, options = {}) {
  return normalizeWorkshopFormat(options?.workshop?.format || client?.workshopAction?.format);
}

function websiteUrl(client) {
  const domain = sanitize(client?.websiteDomain);
  if (!domain) return '';
  if (/^https?:\/\//i.test(domain)) return domain;
  return `https://${domain.replace(/^\/+/, '')}`;
}

function customNeedPhrase(client) {
  const custom = sanitize(client?.details?.emailCustomNeed);
  if (custom) return custom;
  return '[spesifikke behov fra samtalen]';
}

function previewSiteUrl(client) {
  const published = getPublicSalesPreviewUrl(client);
  if (published) return published;
  if (sanitize(client?.id)) return `${SITE_URL}/sales-preview/${encodeURIComponent(client.id)}/`;
  return `${SITE_URL}/sales-preview/`;
}

/** Signed /email/avmeld link (marketing unsubscribe): the page records a real opt-out. Use it in every Asoldi marketing mail. */
export function unsubscribeUrl(client, siteUrl = SITE_URL) {
  return asoldiUnsubscribeUrl(sanitize(client?.id), sanitize(siteUrl) || SITE_URL);
}

export function resolveSalesEmailAssetBase(origin = '') {
  const explicit = sanitize(origin) || sanitize(process.env.PUBLIC_SITE_URL) || SITE_URL;
  return `${explicit.replace(/\/$/, '')}/email/sales`;
}

export function buildSalesEmailAssets({ assetBase = '', embed = false } = {}) {
  const base = sanitize(assetBase) || resolveSalesEmailAssetBase();
  const assets = {};
  for (const [key, spec] of Object.entries(ASSET_FILES)) {
    assets[key] = embed ? `cid:${spec.cid}` : `${base}/${spec.file}`;
  }
  return assets;
}

export function buildSalesEmailInlineAttachments() {
  return Object.values(ASSET_FILES)
    .map((spec) => {
      const path = join(EMAIL_ASSET_DIR, spec.file);
      if (!existsSync(path)) return null;
      return {
        filename: spec.file,
        path,
        cid: spec.cid,
        contentType: spec.type,
        contentDisposition: 'inline',
      };
    })
    .filter(Boolean);
}

/**
 * The unsubscribe link is computed on first access only, i.e. when a layout shows it
 * (showUnsubscribe). Service mail and previews never read it, so rendering them does
 * not touch the email secret store.
 */
function footerLinksFor(client, siteUrl = SITE_URL) {
  const links = { ...FOOTER_LINKS };
  let unsubscribe;
  Object.defineProperty(links, 'unsubscribe', {
    enumerable: true,
    get() {
      if (unsubscribe === undefined) unsubscribe = unsubscribeUrl(client, siteUrl);
      return unsubscribe;
    },
  });
  return links;
}

function signerHtml({ mergeTags = false, sender = {}, moveTarget = 'møtet' } = {}) {
  const emailAddress = sanitize(sender.fromEmail) || SIGNER_EMAIL;
  const email = mergeOrValue(mergeTags, '{{signerEmail}}', escapeHtml(emailAddress));
  const phoneValue = signerPhoneFor(sender);
  const phone = mergeOrValue(mergeTags, '{{signerPhone}}', escapeHtml(phoneValue));
  const name = mergeOrValue(mergeTags, '{{signerName}}', escapeHtml(signerFirstName(sender)));
  const moveNoun = sanitize(moveTarget) || 'møtet';
  return `
    <p style="margin:0 0 8px;">
      Mvh ${name} fra <a href="${SITE_URL}" target="_blank" style="color:#FF5B00;text-decoration:underline;">Asoldi.com</a>
    </p>
    <p style="margin:0 0 10px;color:#5b5b5b;">P.S. Svar på denne e-posten hvis du må flytte ${escapeHtml(moveNoun)}.</p>
    <p style="margin:0;">
      <a href="mailto:${mergeTags ? '{{signerEmail}}' : emailAddress}" style="color:#1a1a1a;text-decoration:none;">${email}</a>
      &nbsp;|&nbsp;
      <a href="tel:${phoneValue.replace(/[^\d+]/g, '')}" style="color:#1a1a1a;text-decoration:none;">${phone}</a>
    </p>`;
}

/** The signing rep's phone: their user profile number, else the office fallback. */
function signerPhoneFor(sender = {}) {
  return sanitize(sender?.phone) || SIGNER_PHONE;
}

function resolveSalesMeetLink(calendar = {}, client = {}) {
  const meet = salesInboxMeetLink({
    ...client,
    calendar: { ...(client?.calendar || {}), ...(calendar || {}) },
  });
  return isRealMeetLink(meet) ? meet : '';
}

function meetOrMapsCta(client, calendar = {}) {
  if (isInPerson(client)) {
    const maps = buildMapsUrl(client);
    return { label: 'Åpne i Kart', url: maps };
  }
  const meet = resolveSalesMeetLink(calendar, client);
  if (meet) return { label: 'Åpne Google Meet', url: meet };
  const htmlLink = sanitize(calendar?.htmlLink);
  if (htmlLink) return { label: 'Åpne i kalenderen', url: htmlLink };
  return { label: '', url: '' };
}

function mergeOrValue(useMergeTags, token, value) {
  return useMergeTags ? token : value;
}

function thankYouBodyHtml(client, calendar = {}, { mergeTags = false } = {}) {
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const whenShort = mergeOrValue(mergeTags, '{{meetingWhen}}', escapeHtml(formatMeetingShort(client?.meetingAt)));
  const business = mergeOrValue(mergeTags, '{{businessName}}', escapeHtml(sanitize(client?.businessName) || 'bedriften din'));
  if (isInPerson(client)) {
    const place = mergeOrValue(mergeTags, '{{meetingPlace}}', escapeHtml(sanitize(client?.meetingPlace) || 'avtalt adresse'));
    return `
    <p style="margin:0 0 14px;">Hei ${firstName},</p>
    <p style="margin:0 0 14px;">Takk for at du booket møte med oss <strong>${whenShort}</strong>.</p>
    <p style="margin:0 0 14px;">
      Under samtalen kommer vi til å se på nettsiden til ${business}, og gleder oss til å gå gjennom den med deg.
    </p>
    <p style="margin:0 0 14px;">Vi møtes hos dere på <strong>${place}</strong>. Vi har satt av ca. 30 minutter.</p>
    <p style="margin:0;">Vi sender en påminnelse før møtet, og ringer deg litt i forkant så alt er klart.</p>`;
  }
  return `
    <p style="margin:0 0 14px;">Hei ${firstName},</p>
    <p style="margin:0 0 14px;">Takk for at du booket møte med oss <strong>${whenShort}</strong>.</p>
    <p style="margin:0 0 14px;">
      Under samtalen kommer vi til å se på nettsiden til ${business}, og gleder oss til å gå gjennom den med deg.
    </p>
    <p style="margin:0 0 8px;">Trykk på knappen under for å gå inn i Google Meet.</p>`;
}

function reminderBodyHtml(client, reminderKind = '24h', { mergeTags = false } = {}) {
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const whenShort = mergeOrValue(mergeTags, '{{meetingWhen}}', escapeHtml(formatMeetingShort(client?.meetingAt)));
  const inPerson = isInPerson(client);
  const kind = normalizeSalesReminderKind(reminderKind);
  const horizon = reminderHorizon(kind);
  const extra = kind === '1h'
    ? (inPerson
      ? 'Sett av et par minutter til å finne frem, så vi kommer raskt i gang.'
      : 'Åpne gjerne 2 minutter før, så vi kommer raskt i gang.')
    : '';
  const ctaHint = inPerson ? '' : 'Trykk på knappen under for å gå inn i Google Meet.';
  return `
    <!-- asoldi-reminder-v3 -->
    <p style="margin:0 0 14px;">Hei ${firstName},</p>
    <p style="margin:0 0 14px;">Vennlig påminnelse: møtet vårt starter ${horizon}. ${whenShort}.</p>
    ${extra ? `<p style="margin:0 0 14px;">${extra}</p>` : ''}
    ${ctaHint ? `<p style="margin:0 0 8px;">${ctaHint}</p>` : ''}`;
}

function reminderAgendaHtml(client, { mergeTags = false } = {}) {
  if (isInPerson(client)) {
    return `<p style="margin:0 0 8px;">Adresse: ${mergeOrValue(mergeTags, '{{meetingPlace}}', escapeHtml(sanitize(client?.meetingPlace) || 'Avtales nærmere'))}</p>`;
  }
  return '';
}

function buildPlainText(lines = []) {
  return lines.filter((line) => line !== null && line !== undefined).join('\n');
}

function withLayout(client, calendar, options, view) {
  const embed = Boolean(options?.embed);
  const mergeTags = Boolean(options?.mergeTags);
  const sender = options?.sender || {};
  const assets = buildSalesEmailAssets({
    assetBase: options?.assetBase,
    embed,
  });
  const payload = {
    ...view,
    assets,
    footerLinks: footerLinksFor(client, options?.siteUrl),
    year: new Date().getFullYear(),
    // Offer emails pass their own signature (no "flytte møtet" P.S.).
    signerHtml: view.signerHtml || signerHtml({ mergeTags, sender }),
    mobileTitle: view.mobileTitle || 'Møtet er bekreftet',
    showUnsubscribe: false,
  };
  const previewVariant = sanitize(options?.previewVariant);
  let html;
  if (previewVariant === 'desktop' || previewVariant === 'pc') {
    html = renderBrandedSalesEmailHtml({ ...payload, variant: 'desktop' });
  } else if (previewVariant === 'mobile' || previewVariant === 'phone') {
    html = renderBrandedSalesEmailHtml({ ...payload, variant: 'mobile' });
  } else {
    html = renderResponsiveSalesEmailHtml(payload);
  }
  return {
    html,
    attachments: embed ? buildSalesEmailInlineAttachments() : [],
    from: sanitize(options?.sender?.from) || resolveSalesEmailFrom(),
    replyTo: sanitize(options?.sender?.replyTo) || sanitize(options?.sender?.fromEmail) || SIGNER_EMAIL,
  };
}

/** Branded Asoldi shell (hero, card, footer) for non-meeting sales emails such as the offer (tilbud). */
export function buildSalesLayoutEmail(client, view = {}, options = {}) {
  return withLayout(client, client?.calendar || {}, options, view);
}

export const SALES_SIGNER = { name: 'Damian', email: SIGNER_EMAIL, phone: SIGNER_PHONE, siteUrl: SITE_URL };

export function getSalesEmailPreviewClient(overrides = {}) {
  const meetingAt = sanitize(overrides.meetingAt) || '2026-09-16T12:00:00.000Z';
  const meetingMode = sanitize(overrides.meetingMode) === 'in-person' ? 'in-person' : 'online';
  const inPerson = meetingMode === 'in-person';
  const baseCalendar = inPerson
    ? {
      meetLink: '',
      htmlLink: 'https://calendar.google.com',
      eventId: 'preview-event',
      googleEmail: 'damian@asoldi.com',
      organizerEmail: 'damian@asoldi.com',
    }
    : {
      meetLink: 'https://meet.google.com/aaa-bbbb-ccc',
      htmlLink: 'https://calendar.google.com',
      eventId: 'preview-event',
      googleEmail: 'damian@asoldi.com',
      organizerEmail: 'damian@asoldi.com',
    };
  return {
    id: 'preview-asoldi',
    product: 'asoldi',
    businessName: inPerson ? 'Asoldi' : 'Asoldi',
    contactPerson: 'Damian Hegdal Chapan',
    contactEmail: 'daracha777@gmail.com',
    meetingMode,
    meetingDurationMinutes: 30,
    agreedTime: true,
    meetingAt,
    websiteDomain: 'asoldi.com',
    meetingPlace: inPerson ? 'Østre berg 10, Trondheim' : '',
    details: {
      emailCustomNeed: '',
    },
    ...overrides,
    calendar: {
      ...baseCalendar,
      ...(overrides.calendar || {}),
    },
    meetingMode: sanitize(overrides.meetingMode) === 'in-person' ? 'in-person' : (sanitize(overrides.meetingMode) === 'online' ? 'online' : meetingMode),
  };
}

/** Preview fixture whose workshop clock is not the sales meeting or the offer start date. */
export function getSalesWorkshopPreviewClient(overrides = {}) {
  const {
    format: formatHint,
    workshopAction: incomingAction = {},
    details: detailsOverride,
    ...rest
  } = overrides;
  const format = normalizeWorkshopFormat(incomingAction.format || formatHint);
  const meetLink = Object.prototype.hasOwnProperty.call(incomingAction, 'meetLink')
    ? sanitize(incomingAction.meetLink)
    : (format === 'mote' ? 'https://meet.google.com/aaa-bbbb-ccc' : '');
  return getSalesEmailPreviewClient({
    ...rest,
    details: {
      emailCustomNeed: '',
      meetingQuote: { startDate: '2026-11-01' },
      ...(detailsOverride || {}),
    },
    workshopAction: {
      name: 'Workshop',
      ...incomingAction,
      format,
      dueAt: sanitize(incomingAction.dueAt) || '2026-10-08T12:00:00.000Z',
      meetLink,
    },
  });
}

export function buildSalesEmailPreviewPage(kind = 'thank-you', options = {}) {
  const modeRaw = sanitize(options.meetingMode || options.mode).toLowerCase();
  const meetingMode = modeRaw === 'in-person' || modeRaw === 'irl' || modeRaw === 'physical' ? 'in-person' : 'online';
  const client = options.client || getSalesEmailPreviewClient({ meetingMode });
  const calendar = options.calendar || client.calendar || {};
  const view = sanitize(options.previewVariant || options.view).toLowerCase();
  const reminderKind = normalizeSalesReminderKind(options.reminderKind);
  if (!view || view === 'index' || view === 'both') {
    const base = sanitize(options.previewBasePath)
      || (kind === 'reminder' ? '/email/preview/sales-reminder' : '/email/preview/sales-thank-you');
    const extra = kind === 'reminder' ? `&kind=${encodeURIComponent(reminderKind)}` : '';
    const modeQuery = `&mode=${encodeURIComponent(meetingMode)}`;
    return renderSalesEmailPreviewIndex({
      pcHref: `${base}?view=pc${modeQuery}${extra}`,
      phoneHref: `${base}?view=phone${modeQuery}${extra}`,
    });
  }
  const previewVariant = view === 'phone' || view === 'mobile' ? 'mobile' : 'desktop';
  const message = kind === 'reminder'
    ? buildSalesReminderEmail(client, calendar, reminderKind, {
      assetBase: options.assetBase,
      siteUrl: options.siteUrl,
      previewVariant,
    })
    : buildSalesThankYouEmail(client, calendar, {
      assetBase: options.assetBase,
      siteUrl: options.siteUrl,
      previewVariant,
    });
  const note = escapeHtml(
    previewVariant === 'mobile'
      ? 'Samme mal som sendes, vist i 390px. Google Calendar-feltet i Gmail kommer i tillegg når invitasjonen sendes.'
      : 'Samme mal som sendes, vist i PC-bredde. Oransje bakgrunn, hero og footer er full bredde. Tekstkortet er 800px.'
  );
  return renderSalesEmailDocument({
    title: message.subject,
    html: message.html,
    note,
    frame: previewVariant === 'mobile' ? 'mobile' : 'desktop',
  });
}

export function buildSalesThankYouEmail(client, calendar = {}, options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const inPerson = isInPerson(client);
  const slot = mergeTags ? '{{meetingSlot}}' : formatMeetingSlot(client?.meetingAt);
  const subject = inPerson
    ? `Bekreftet: fysisk møte ${slot}`
    : `Bekreftet: online møte ${slot}`;
  const cta = inPerson ? { label: '', url: '' } : meetOrMapsCta(client, calendar);
  const layout = withLayout(client, calendar, options, {
    preheader: inPerson
      ? `Vi har satt av 30 min til ${mergeTags ? '{{businessName}}' : (sanitize(client?.businessName) || 'dere')} — adressen er i e-posten.`
      : `Vi har satt av ${CLIENT_MEETING_DURATION_MINUTES} min til ${mergeTags ? '{{businessName}}' : (sanitize(client?.businessName) || 'dere')} — Meet-lenken er her.`,
    title: inPerson ? 'Fysisk møte bekreftet' : 'Møtet bekreftet',
    mobileTitle: inPerson ? 'Fysisk møte bekreftet' : 'Møtet er bekreftet',
    bodyHtml: thankYouBodyHtml(client, calendar, { mergeTags }),
    agendaHtml: '',
    closingHtml: '',
    ctaLabel: cta.label,
    ctaUrl: inPerson ? '' : (mergeTags ? '{{meetLink}}' : cta.url),
    showTestimonial: true,
  });

  const text = buildPlainText([
    'Møtet bekreftet',
    '',
    `Hei ${extractFirstName(client?.contactPerson)},`,
    '',
    `Takk for at du booket møte med oss ${formatMeetingShort(client?.meetingAt)}.`,
    `Under samtalen kommer vi til å se på nettsiden til ${sanitize(client?.businessName) || 'bedriften din'}, og gleder oss til å gå gjennom den med deg.`,
    '',
    inPerson
      ? `Adresse: ${sanitize(client?.meetingPlace) || 'Avtales nærmere'}`
      : (resolveSalesMeetLink(calendar, client) ? `Google Meet: ${resolveSalesMeetLink(calendar, client)}` : 'Møtelenke kommer i kalenderinvitasjonen.'),
    inPerson ? 'Vi har satt av ca. 30 minutter.' : null,
    inPerson ? 'Vi sender en påminnelse før møtet, og ringer deg litt i forkant så alt er klart.' : null,
    '',
    'Svar på denne e-posten hvis du må flytte møtet.',
    '',
    SIGNER_NAME,
    SIGNER_EMAIL,
    SIGNER_PHONE,
  ]);

  return {
    subject,
    text,
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
  };
}

function workshopBodyHtml(client, options = {}, { mergeTags = false } = {}) {
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const dueAt = resolveWorkshopDueAt(client, options);
  const whenShort = mergeOrValue(mergeTags, '{{workshopWhen}}', escapeHtml(formatMeetingShort(dueAt)));
  const business = mergeOrValue(mergeTags, '{{businessName}}', escapeHtml(sanitize(client?.businessName) || 'bedriften din'));
  const format = resolveWorkshopFormat(client, options);
  const meetLink = resolveWorkshopMeetLink(client, options);
  const showMeet = format === 'mote' && (mergeTags || isRealMeetLink(meetLink));
  const common = `
    <p style="margin:0 0 14px;">Hei ${firstName},</p>
    <p style="margin:0 0 14px;">Takk for at du booket workshop med oss <strong>${whenShort}</strong>.</p>
    <p style="margin:0 0 14px;">
      I workshopen går vi gjennom hva nettsiden til ${business} skal inneholde, og hva vi trenger fra dere for å komme i gang. Vi har satt av ca. ${CLIENT_MEETING_DURATION_MINUTES} minutter.
    </p>`;
  if (format === 'sms-ring') {
    return `${common}
    <p style="margin:0;">Vi tar workshopen på telefon eller SMS til avtalt tid. Du trenger ikke å logge inn i Google Meet.</p>`;
  }
  if (showMeet) {
    return `${common}
    <p style="margin:0 0 8px;">Trykk på knappen under for å gå inn i Google Meet.</p>`;
  }
  return common;
}

export function buildSalesWorkshopEmail(client, calendar = {}, options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const sender = options?.sender || {};
  const dueAt = resolveWorkshopDueAt(client, options);
  const format = resolveWorkshopFormat(client, options);
  const meetLink = resolveWorkshopMeetLink(client, options);
  const showMeet = format === 'mote' && (mergeTags || isRealMeetLink(meetLink));
  const slot = mergeTags ? '{{workshopSlot}}' : formatMeetingSlot(dueAt);
  const businessName = mergeTags ? '{{businessName}}' : (sanitize(client?.businessName) || 'dere');
  const subject = `Bekreftet: workshop ${slot}`;
  const preheader = format === 'sms-ring'
    ? `Vi har satt av ${CLIENT_MEETING_DURATION_MINUTES} min til ${businessName}. Workshopen er på telefon eller SMS — du trenger ikke å logge inn i Meet.`
    : `Vi har satt av ${CLIENT_MEETING_DURATION_MINUTES} min til ${businessName} — Meet-lenken er her.`;
  const layout = withLayout(client, calendar, options, {
    preheader,
    title: 'Workshop bekreftet',
    mobileTitle: 'Workshop bekreftet',
    hideIllustration: true,
    bodyHtml: workshopBodyHtml(client, options, { mergeTags }),
    agendaHtml: '',
    closingHtml: '',
    ctaLabel: showMeet ? 'Åpne Google Meet' : '',
    ctaUrl: showMeet ? (mergeTags ? '{{workshopMeetLink}}' : meetLink) : '',
    showTestimonial: true,
    signerHtml: signerHtml({ mergeTags, sender, moveTarget: 'workshopen' }),
  });

  const text = buildPlainText([
    'Workshop bekreftet',
    '',
    `Hei ${extractFirstName(client?.contactPerson)},`,
    '',
    `Takk for at du booket workshop med oss ${formatMeetingShort(dueAt)}.`,
    `I workshopen går vi gjennom hva nettsiden til ${sanitize(client?.businessName) || 'bedriften din'} skal inneholde, og hva vi trenger fra dere for å komme i gang. Vi har satt av ca. ${CLIENT_MEETING_DURATION_MINUTES} minutter.`,
    format === 'sms-ring'
      ? 'Vi tar workshopen på telefon eller SMS til avtalt tid. Du trenger ikke å logge inn i Google Meet.'
      : (showMeet && !mergeTags ? `Google Meet: ${meetLink}` : null),
    '',
    'Svar på denne e-posten hvis du må flytte workshopen.',
    '',
    SIGNER_NAME,
    SIGNER_EMAIL,
    SIGNER_PHONE,
  ]);

  return {
    subject,
    text,
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
  };
}

function portalCta(client = {}, mergeTags = false) {
  if (mergeTags) return { label: 'Åpne kundeportalen', url: '{{portalUrl}}' };
  const connected = sanitize(client?.portalUserId) || sanitize(client?.clientEmail);
  if (!connected) return { label: '', url: '' };
  return { label: 'Åpne kundeportalen', url: `${SITE_URL}/kunde` };
}

function preWorkshopNeedBlockHtml(needLines = []) {
  return dataInnsamlingNeedListHtml(needLines);
}

export function buildPreWorkshopEmail(client, calendar = {}, options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const sender = options?.sender || {};
  const hasTime = Boolean(options?.hasTime);
  const needLines = Array.isArray(options?.needLines) ? options.needLines : [];
  const bookingLink = sanitize(options?.bookingLink);
  const dueAt = resolveWorkshopDueAt(client, options);
  const format = resolveWorkshopFormat(client, options);
  const meetLink = resolveWorkshopMeetLink(client, options);
  const showMeet = hasTime && format === 'mote' && (mergeTags || isRealMeetLink(meetLink));
  const slot = mergeTags ? '{{workshopSlot}}' : formatMeetingSlot(dueAt);
  const whenShort = mergeTags ? '{{workshopWhen}}' : formatMeetingShort(dueAt);
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const business = mergeOrValue(mergeTags, '{{businessName}}', escapeHtml(sanitize(client?.businessName) || 'bedriften din'));
  const portal = portalCta(client, mergeTags);
  const needHtml = preWorkshopNeedBlockHtml(needLines);

  if (!hasTime) {
    const title = 'Før workshopen';
    const layout = withLayout(client, calendar, options, {
      preheader: 'Dette trenger vi før workshopen — svar med når dere har tid.',
      title,
      mobileTitle: title,
      hideIllustration: true,
      bodyHtml: `
      <p style="margin:0 0 14px;">Hei ${firstName},</p>
      <p style="margin:0 0 14px;">Takk for at dere signerte. Før workshopen for ${business} trenger vi dette fra dere:</p>
      ${needHtml}
      <p style="margin:0 0 14px;">Svar med når dere har tid til workshop (ca. ${CLIENT_MEETING_DURATION_MINUTES} min). Vi kan ta møtet etter at dere har sendt oss det vi trenger, eller når dere har kommet så langt dere kan.</p>
      <p style="margin:0;">${bookingLink ? 'Velg en tid som passer i kalenderen, eller svar på denne e-posten.' : 'Svar på denne e-posten så setter vi opp tidspunktet.'}</p>`,
      agendaHtml: '',
      closingHtml: '',
      ctaLabel: bookingLink ? 'Velg tid for workshop' : portal.label,
      ctaUrl: bookingLink || portal.url,
      showTestimonial: true,
      signerHtml: signerHtml({ mergeTags, sender, moveTarget: 'workshopen' }),
    });
    return {
      subject: `Før workshopen: dette trenger vi til ${sanitize(client?.businessName) || 'nettsiden'}`,
      text: buildPlainText([
        title,
        '',
        `Hei ${extractFirstName(client?.contactPerson)},`,
        '',
        `Takk for at dere signerte. Før workshopen for ${sanitize(client?.businessName) || 'bedriften din'} trenger vi dette fra dere:`,
        '',
        ...(needLines.length
          ? needLinesText(needLines)
          : ['Vi har det meste, men svar gjerne med når dere har tid.']),
        '',
        `Svar med når dere har tid til workshop (ca. ${CLIENT_MEETING_DURATION_MINUTES} min). Vi kan ta møtet etter at dere har sendt oss det vi trenger, eller når dere har kommet så langt dere kan.`,
        ...(bookingLink ? ['', 'Velg en tid som passer i kalenderen, eller svar på denne e-posten.', '', `Velg tid: ${bookingLink}`] : []),
        '',
        SIGNER_NAME,
        SIGNER_EMAIL,
        SIGNER_PHONE,
      ]),
      html: layout.html,
      from: layout.from,
      replyTo: layout.replyTo,
      attachments: layout.attachments,
    };
  }

  const title = 'Workshop bekreftet';
  const listLead = 'Vi gleder oss til workshopen. Prøv å samle så mye som mulig av listen under før møtet.';
  const workshopIntro = workshopBodyHtml(client, options, { mergeTags });
  const bookingParagraph = bookingLink
    ? `<p style="margin:14px 0 0;">Passer ikke tiden? Velg en ny tid: <a href="${escapeHtml(bookingLink)}">${escapeHtml(bookingLink)}</a></p>`
    : '';
  const layout = withLayout(client, calendar, options, {
    preheader: format === 'sms-ring'
      ? `Vi har satt av ${CLIENT_MEETING_DURATION_MINUTES} min til ${sanitize(client?.businessName) || 'dere'}. Workshopen er på telefon eller SMS.`
      : `Vi har satt av ${CLIENT_MEETING_DURATION_MINUTES} min til ${sanitize(client?.businessName) || 'dere'} — Meet-lenken er her.`,
    title,
    mobileTitle: title,
    hideIllustration: true,
    bodyHtml: `
      ${workshopIntro}
      <p style="margin:14px 0;">${escapeHtml(listLead)}</p>
      ${needHtml}${bookingParagraph}`,
    agendaHtml: '',
    closingHtml: '',
    ctaLabel: showMeet ? 'Åpne Google Meet' : portal.label,
    ctaUrl: showMeet ? (mergeTags ? '{{workshopMeetLink}}' : meetLink) : portal.url,
    showTestimonial: true,
    signerHtml: signerHtml({ mergeTags, sender, moveTarget: 'workshopen' }),
  });
  return {
    subject: `Bekreftet: workshop ${slot}`,
    text: buildPlainText([
      title,
      '',
      `Hei ${extractFirstName(client?.contactPerson)},`,
      '',
      `Takk for at du booket workshop med oss ${whenShort}.`,
      `I workshopen går vi gjennom hva nettsiden til ${sanitize(client?.businessName) || 'bedriften din'} skal inneholde. Vi har satt av ca. ${CLIENT_MEETING_DURATION_MINUTES} minutter.`,
      listLead,
      '',
      ...(needLines.length
        ? needLinesText(needLines)
        : []),
      '',
      'Svar på denne e-posten hvis du må flytte workshopen.',
      ...(bookingLink ? [`Passer ikke tiden? Velg en ny tid: ${bookingLink}`] : []),
      '',
      SIGNER_NAME,
      SIGNER_EMAIL,
      SIGNER_PHONE,
    ]),
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
  };
}

export function resolveIterationDueAt(client = {}, options = {}) {
  return sanitize(options?.iteration?.dueAt)
    || sanitize(options?.iteration?.at)
    || sanitize(client?.workshop?.iterationMeeting?.dueAt);
}

function resolveIterationMeetLink(client = {}, options = {}) {
  const fromOptions = sanitize(options?.iteration?.meetLink);
  if (fromOptions) return fromOptions;
  return sanitize(client?.workshop?.iterationMeeting?.meetLink);
}

function iterationBodyHtml(client, options = {}, { mergeTags = false } = {}) {
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const dueAt = resolveIterationDueAt(client, options);
  const whenShort = mergeOrValue(mergeTags, '{{iterationWhen}}', escapeHtml(formatMeetingShort(dueAt)));
  const business = mergeOrValue(mergeTags, '{{businessName}}', escapeHtml(sanitize(client?.businessName) || 'bedriften din'));
  const meetLink = resolveIterationMeetLink(client, options);
  const showMeet = mergeTags || isRealMeetLink(meetLink);
  return `
    <p style="margin:0 0 14px;">Hei ${firstName},</p>
    <p style="margin:0 0 14px;">Takk for at du booket iterasjonsmøte med oss <strong>${whenShort}</strong>.</p>
    <p style="margin:0 0 14px;">
      Vi går gjennom nettsiden til ${business} og det som skal justeres. Vi har satt av ca. ${CLIENT_MEETING_DURATION_MINUTES} minutter.
    </p>
    ${showMeet ? '<p style="margin:0 0 8px;">Trykk på knappen under for å gå inn i Google Meet.</p>' : ''}`;
}

export function buildSalesIterationEmail(client, calendar = {}, options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const sender = options?.sender || {};
  const dueAt = resolveIterationDueAt(client, options);
  const meetLink = resolveIterationMeetLink(client, options) || sanitize(calendar?.meetLink);
  const showMeet = mergeTags || isRealMeetLink(meetLink);
  const slot = mergeTags ? '{{iterationSlot}}' : formatMeetingSlot(dueAt);
  const businessName = mergeTags ? '{{businessName}}' : (sanitize(client?.businessName) || 'dere');
  const layout = withLayout(client, calendar, options, {
    preheader: `Vi har satt av ${CLIENT_MEETING_DURATION_MINUTES} min til ${businessName} — Meet-lenken er her.`,
    title: 'Iterasjonsmøte bekreftet',
    mobileTitle: 'Iterasjonsmøte bekreftet',
    hideIllustration: true,
    bodyHtml: iterationBodyHtml(client, options, { mergeTags }),
    agendaHtml: '',
    closingHtml: '',
    ctaLabel: showMeet ? 'Åpne Google Meet' : '',
    ctaUrl: showMeet ? (mergeTags ? '{{iterationMeetLink}}' : meetLink) : '',
    showTestimonial: true,
    signerHtml: signerHtml({ mergeTags, sender, moveTarget: 'iterasjonsmøtet' }),
  });

  const text = buildPlainText([
    'Iterasjonsmøte bekreftet',
    '',
    `Hei ${extractFirstName(client?.contactPerson)},`,
    '',
    `Takk for at du booket iterasjonsmøte med oss ${formatMeetingShort(dueAt)}.`,
    `Vi går gjennom nettsiden til ${sanitize(client?.businessName) || 'bedriften din'} og det som skal justeres. Vi har satt av ca. ${CLIENT_MEETING_DURATION_MINUTES} minutter.`,
    showMeet && !mergeTags ? `Google Meet: ${meetLink}` : null,
    '',
    'Svar på denne e-posten hvis du må flytte iterasjonsmøtet.',
    '',
    SIGNER_NAME,
    SIGNER_EMAIL,
    SIGNER_PHONE,
  ]);

  return {
    subject: `Bekreftet: iterasjonsmøte ${slot}`,
    text,
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
  };
}

export function getSalesIterationPreviewClient(overrides = {}) {
  const incoming = overrides.workshop && typeof overrides.workshop === 'object' ? overrides.workshop : {};
  const meeting = incoming.iterationMeeting && typeof incoming.iterationMeeting === 'object'
    ? incoming.iterationMeeting
    : {};
  return getSalesEmailPreviewClient({
    ...overrides,
    workshop: {
      ...incoming,
      iterationMeeting: {
        name: 'Iterasjonsmøte',
        format: 'mote',
        dueAt: sanitize(meeting.dueAt) || '2026-10-15T12:00:00.000Z',
        meetLink: Object.prototype.hasOwnProperty.call(meeting, 'meetLink')
          ? sanitize(meeting.meetLink)
          : 'https://meet.google.com/aaa-bbbb-ccc',
        ...meeting,
      },
    },
  });
}

function workshopReminderHorizon(kind = '24h') {
  if (kind === '3d' || kind === '72h') return 'om 3 dager';
  return 'om 24 timer';
}

function workshopReminderKind(value = '24h') {
  const raw = sanitize(value).toLowerCase();
  if (raw === '3d' || raw === '72h' || raw.includes('3d')) return '3d';
  return '24h';
}

function workshopReminderBodyHtml(client, reminderKind = '24h', options = {}, { mergeTags = false } = {}) {
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const dueAt = resolveWorkshopDueAt(client, options);
  const whenShort = mergeOrValue(mergeTags, '{{workshopWhen}}', escapeHtml(formatMeetingShort(dueAt)));
  const business = mergeOrValue(mergeTags, '{{businessName}}', escapeHtml(sanitize(client?.businessName) || 'bedriften din'));
  const format = resolveWorkshopFormat(client, options);
  const meetLink = resolveWorkshopMeetLink(client, options);
  const showMeet = format === 'mote' && (mergeTags || isRealMeetLink(meetLink));
  const horizon = workshopReminderHorizon(reminderKind);
  const common = `
    <p style="margin:0 0 14px;">Hei ${firstName},</p>
    <p style="margin:0 0 14px;">Vennlig påminnelse: workshopen for ${business} starter ${horizon}. ${whenShort}.</p>
    <p style="margin:0 0 14px;">Vi har satt av ca. ${CLIENT_MEETING_DURATION_MINUTES} minutter.</p>`;
  if (format === 'sms-ring' || format === 'sms' || format === 'ring') {
    return `${common}
    <p style="margin:0;">Vi tar workshopen på telefon eller SMS til avtalt tid. Du trenger ikke å logge inn i Google Meet.</p>`;
  }
  if (showMeet) {
    return `${common}
    <p style="margin:0 0 8px;">Trykk på knappen under for å gå inn i Google Meet. Kalenderfilen ligger vedlagt.</p>`;
  }
  return common;
}

export function buildWorkshopReminderEmail(client, calendar = {}, reminderKind = '24h', options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const sender = options?.sender || {};
  const kind = workshopReminderKind(reminderKind);
  const dueAt = resolveWorkshopDueAt(client, options);
  const format = resolveWorkshopFormat(client, options);
  const meetLink = resolveWorkshopMeetLink(client, options) || sanitize(calendar?.meetLink);
  const showMeet = format === 'mote' && (mergeTags || isRealMeetLink(meetLink));
  const slot = mergeTags ? '{{workshopSlot}}' : formatMeetingSlot(dueAt);
  const businessName = mergeTags ? '{{businessName}}' : (sanitize(client?.businessName) || 'dere');
  const horizon = workshopReminderHorizon(kind);
  const layout = withLayout(client, calendar, options, {
    preheader: `Workshopen starter ${horizon}.`,
    title: kind === '3d' ? 'Påminnelse: workshop om 3 dager' : 'Påminnelse: workshop om 24 timer',
    mobileTitle: kind === '3d' ? 'Workshop om 3 dager' : 'Workshop om 24 timer',
    hideIllustration: true,
    bodyHtml: workshopReminderBodyHtml(client, kind, options, { mergeTags }),
    agendaHtml: '',
    closingHtml: '',
    ctaLabel: showMeet ? 'Åpne Google Meet' : '',
    ctaUrl: showMeet ? (mergeTags ? '{{workshopMeetLink}}' : meetLink) : '',
    showTestimonial: true,
    signerHtml: signerHtml({ mergeTags, sender, moveTarget: 'workshopen' }),
  });
  const invite = format === 'mote'
    ? buildSalesCalendarInvite({
      ...client,
      meetingAt: dueAt,
      meetingMode: 'online',
      contactEmail: client?.contactEmail,
    }, {
      ...(calendar || {}),
      meetLink: meetLink || calendar?.meetLink,
      eventId: client?.workshopAction?.calendarEventId || calendar?.eventId,
    }, {
      sender,
      organizerEmail: SIGNER_EMAIL,
      organizerName: 'Damian',
      durationMinutes: CLIENT_MEETING_DURATION_MINUTES,
      summary: `${sanitize(client?.businessName) || 'Kunde'} · Workshop med Asoldi`,
    })
    : null;
  return {
    subject: `Påminnelse: workshop ${slot}`,
    text: buildPlainText([
      `Hei ${extractFirstName(client?.contactPerson)},`,
      '',
      `Vennlig påminnelse: workshopen for ${businessName} starter ${horizon}. ${formatMeetingShort(dueAt)}.`,
      format === 'mote' && showMeet && !mergeTags ? `Google Meet: ${meetLink}` : null,
      format !== 'mote' ? 'Vi tar workshopen på telefon eller SMS til avtalt tid.' : null,
      '',
      SIGNER_NAME,
    ]),
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
    icalEvent: invite || undefined,
  };
}

// Gate rows (source 'gate', each with a group) render as groups; every other need list renders
// exactly as before.
const GATE_ROW_GROUPS = ['Merke', 'Innhold', 'Kontakt', 'Bilder', 'Nettbutikk', 'Synlighet'];

function isGateNeedRows(rows = []) {
  return Array.isArray(rows) && rows.length > 0 && rows.every((row) => row?.source === 'gate' && sanitize(row?.group));
}

function gateRowGroups(rows = []) {
  const order = [...GATE_ROW_GROUPS, ...rows.map((row) => sanitize(row?.group)).filter((group) => !GATE_ROW_GROUPS.includes(group))];
  return [...new Set(order)]
    .map((group) => ({ group, rows: rows.filter((row) => sanitize(row?.group) === group) }))
    .filter((entry) => entry.rows.length);
}

function gateNeedGroupsHtml(rows = [], { lead = 'Vi trenger fortsatt dette fra dere:' } = {}) {
  const blocks = gateRowGroups(rows).map(({ group, rows: groupRows }) => {
    const items = groupRows.map((row) => {
      const title = escapeHtml(sanitize(row?.title) || 'Opplysning');
      const detail = escapeHtml(sanitize(row?.detail));
      return `<li style="margin:0 0 6px;">${row?.placeholder ? title : `<strong>${title}</strong>`}${detail ? `<br />${detail}` : ''}</li>`;
    }).join('');
    return `<p style="margin:0 0 4px;font-weight:600;">${escapeHtml(group)}</p><ul style="margin:0 0 12px;padding-left:18px;">${items}</ul>`;
  }).join('');
  return `${lead ? `<p style="margin:0 0 8px;">${escapeHtml(lead)}</p>` : ''}${blocks}`;
}

function gateNeedGroupsText(rows = []) {
  const out = [];
  for (const { group, rows: groupRows } of gateRowGroups(rows)) {
    if (out.length) out.push('');
    out.push(`${group}:`);
    for (const row of groupRows) out.push(`- ${sanitize(row?.title)}${sanitize(row?.detail) ? ` (${sanitize(row.detail)})` : ''}`);
  }
  return out;
}

function needLinesText(needLines = []) {
  const rows = Array.isArray(needLines) ? needLines : [];
  if (isGateNeedRows(rows)) return gateNeedGroupsText(rows);
  return rows.map((row) => `- ${sanitize(row?.title)}${sanitize(row?.detail) ? `: ${sanitize(row.detail)}` : ''}`);
}

function dataInnsamlingNeedListHtml(needLines = []) {
  const rows = Array.isArray(needLines) ? needLines : [];
  if (isGateNeedRows(rows)) return gateNeedGroupsHtml(rows);
  if (!rows.length) {
    return '<p style="margin:0 0 14px;">Vi mangler fortsatt noen opplysninger for å ferdigstille nettsiden. Svar på denne e-posten så hjelper vi deg videre.</p>';
  }
  const items = rows.map((row) => {
    const title = escapeHtml(sanitize(row?.title) || 'Opplysning');
    const detail = escapeHtml(sanitize(row?.detail));
    return `<li style="margin:0 0 8px;"><strong>${title}</strong>${detail ? `<br />${detail}` : ''}</li>`;
  }).join('');
  return `<p style="margin:0 0 8px;">Vi trenger fortsatt dette fra dere:</p><ul style="margin:0 0 14px;padding-left:18px;">${items}</ul>`;
}

export function buildDataInnsamlingEmail(client, calendar = {}, wave = 1, options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const sender = options?.sender || {};
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const business = mergeOrValue(mergeTags, '{{businessName}}', escapeHtml(sanitize(client?.businessName) || 'bedriften din'));
  const waveNum = Number(wave) === 2 ? 2 : 1;
  const title = waveNum === 2 ? 'Påminnelse: vi trenger innhold til nettsiden' : 'Vi trenger innhold til nettsiden';
  const intro = waveNum === 2
    ? `En kort påminnelse: vi mangler fortsatt noen ting for nettsiden til ${business}.`
    : `For å komme videre med nettsiden til ${business} trenger vi litt mer fra dere.`;
  const needLines = Array.isArray(options?.needLines) ? options.needLines : [];
  const layout = withLayout(client, calendar, options, {
    preheader: waveNum === 2
      ? 'Påminnelse om innhold vi fortsatt trenger til nettsiden.'
      : 'Dette trenger vi fra dere for å ferdigstille nettsiden.',
    title,
    mobileTitle: title,
    hideIllustration: true,
    bodyHtml: `
      <p style="margin:0 0 14px;">Hei ${firstName},</p>
      <p style="margin:0 0 14px;">${intro}</p>
      ${dataInnsamlingNeedListHtml(needLines)}
      <p style="margin:0;">Svar på denne e-posten, så tar vi det derfra.</p>`,
    agendaHtml: '',
    closingHtml: '',
    ctaLabel: '',
    ctaUrl: '',
    showTestimonial: true,
    signerHtml: signerHtml({ mergeTags, sender, moveTarget: 'workshopen' }),
  });
  return {
    subject: waveNum === 2
      ? `Påminnelse: innhold til ${sanitize(client?.businessName) || 'nettsiden'}`
      : `Innhold vi trenger til ${sanitize(client?.businessName) || 'nettsiden'}`,
    text: buildPlainText([
      `Hei ${extractFirstName(client?.contactPerson)},`,
      '',
      intro.replace(/<[^>]+>/g, ''),
      '',
      ...(needLines.length
        ? needLinesText(needLines)
        : ['Vi mangler fortsatt noen opplysninger. Svar på denne e-posten.']),
      '',
      SIGNER_NAME,
    ]),
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
  };
}

/**
 * The mail two hours after the workshop. `lines` are gate mail rows (grouped by Merke, Innhold,
 * Kontakt, Bilder, Nettbutikk and Synlighet); `placeholders` is the sentence about template
 * pictures still on the site; `ready` gives the variant for a client who has sent everything;
 * `bookingLink` adds a booking button when a booking link exists. Layout options (sender,
 * assetBase, embed, mergeTags, previewVariant) are the same as for the other sales mails.
 */
export function buildPostWorkshopEmail(client, options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const sender = options?.sender || {};
  const rows = (Array.isArray(options?.lines) ? options.lines : []).filter((row) => sanitize(row?.title));
  const placeholders = sanitize(options?.placeholders);
  const bookingLink = sanitize(options?.bookingLink);
  const ready = options?.ready === true || (!rows.length && !placeholders);
  const firstName = mergeOrValue(mergeTags, '{{firstName}}', escapeHtml(extractFirstName(client?.contactPerson)));
  const business = mergeOrValue(mergeTags, '{{businessName}}', escapeHtml(sanitize(client?.businessName) || 'bedriften din'));
  const businessText = sanitize(client?.businessName) || 'bedriften din';
  const listRows = placeholders && !rows.some((row) => row?.placeholder)
    ? [...rows, { id: 'placeholders', group: 'Bilder', title: placeholders, detail: '', source: 'gate', placeholder: true }]
    : rows;
  const listHtml = listRows.length
    ? (isGateNeedRows(listRows) ? gateNeedGroupsHtml(listRows, { lead: '' }) : dataInnsamlingNeedListHtml(listRows))
    : '';
  const title = 'Takk for workshopen';
  const intro = ready
    ? `Takk for workshopen. Vi har det vi trenger for å starte på nettsiden til ${business}, og sier fra når det første utkastet er klart.`
    : `Takk for workshopen. Her er det vi fortsatt trenger for å komme i gang med nettsiden til ${business}:`;
  const layout = withLayout(client, client?.calendar || {}, options, {
    preheader: ready ? 'Vi har det vi trenger og starter på nettsiden.' : 'Dette trenger vi fra dere etter workshopen.',
    title,
    mobileTitle: title,
    hideIllustration: true,
    bodyHtml: `
      <p style="margin:0 0 14px;">Hei ${firstName},</p>
      <p style="margin:0 0 14px;">${intro}</p>
      ${ready ? '' : listHtml}
      <p style="margin:0;">${ready ? 'Svar på denne e-posten hvis du lurer på noe.' : 'Svar på denne e-posten med det dere har, så tar vi det derfra.'}</p>`,
    agendaHtml: '',
    closingHtml: '',
    ctaLabel: bookingLink ? 'Book neste møte' : '',
    ctaUrl: bookingLink,
    showTestimonial: false,
    signerHtml: signerHtml({ mergeTags, sender, moveTarget: 'workshopen' }),
  });
  const textIntro = ready
    ? `Takk for workshopen. Vi har det vi trenger for å starte på nettsiden til ${businessText}, og sier fra når det første utkastet er klart.`
    : `Takk for workshopen. Her er det vi fortsatt trenger for å komme i gang med nettsiden til ${businessText}:`;
  return {
    subject: ready
      ? `Takk for workshopen – vi starter på nettsiden til ${businessText}`
      : `Etter workshopen: dette trenger vi til ${businessText}`,
    text: buildPlainText([
      `Hei ${extractFirstName(client?.contactPerson)},`,
      '',
      textIntro,
      ...(ready ? [] : ['', ...needLinesText(listRows)]),
      '',
      ready ? 'Svar på denne e-posten hvis du lurer på noe.' : 'Svar på denne e-posten med det dere har, så tar vi det derfra.',
      ...(bookingLink ? ['', `Book neste møte: ${bookingLink}`] : []),
      '',
      SIGNER_NAME,
    ]),
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
    ready,
  };
}

export function buildSalesReminderEmail(client, calendar = {}, reminderKind = '24h', options = {}) {
  const mergeTags = Boolean(options?.mergeTags);
  const inPerson = isInPerson(client);
  const kind = normalizeSalesReminderKind(reminderKind);
  const horizon = reminderHorizon(kind);
  const subject = inPerson
    ? `Påminnelse: Fysisk møte med Asoldi ${horizon}`
    : `Påminnelse: Online møte med Asoldi ${horizon}`;
  const cta = inPerson ? { label: '', url: '' } : meetOrMapsCta(client, calendar);
  const layout = withLayout(client, calendar, options, {
    preheader: `Møtet starter ${horizon}.`,
    title: reminderTitle(kind, inPerson),
    mobileTitle: reminderTitle(kind, inPerson),
    bodyHtml: reminderBodyHtml(client, kind, { mergeTags }),
    agendaHtml: reminderAgendaHtml(client, { mergeTags }),
    closingHtml: '',
    ctaLabel: cta.label,
    ctaUrl: inPerson ? '' : (mergeTags ? '{{meetLink}}' : cta.url),
    showTestimonial: true,
  });

  const text = buildPlainText([
    `Hei ${extractFirstName(client?.contactPerson)},`,
    '',
    `Vennlig påminnelse: møtet vårt starter ${horizon}. ${formatMeetingShort(client?.meetingAt)}.`,
    inPerson
      ? `Adresse: ${sanitize(client?.meetingPlace) || 'Avtales nærmere'}`
      : (resolveSalesMeetLink(calendar, client) ? `Google Meet: ${resolveSalesMeetLink(calendar, client)}` : ''),
    '',
    SIGNER_NAME,
  ]);

  return {
    subject,
    text,
    html: layout.html,
    from: layout.from,
    replyTo: layout.replyTo,
    attachments: layout.attachments,
  };
}

function buildInviteUid(calendar = {}, client = {}) {
  const icalUid = sanitize(calendar?.iCalUID);
  if (icalUid) return icalUid;
  const eventId = sanitize(calendar?.eventId);
  if (eventId) return `${eventId}@google.com`;
  const baseId = sanitize(client?.id) || 'sales-meeting';
  const when = sanitize(client?.meetingAt).replace(/[^0-9TZ]/g, '') || String(Date.now());
  return `${baseId}-${when}@google.com`;
}

export function buildSalesCalendarInvite(client, calendar = {}, options = {}) {
  const attendeeEmail = sanitize(client?.contactEmail).toLowerCase();
  if (!isEmail(attendeeEmail)) return null;
  const startIso = sanitize(client?.meetingAt);
  const startMs = new Date(startIso).getTime();
  if (!Number.isFinite(startMs)) return null;

  const mergedCalendar = { ...(client?.calendar || {}), ...(calendar || {}) };
  const organizerEmail = resolveSalesMeetingOrganizerEmail({
    calendar: mergedCalendar,
    organizerEmail: options?.organizerEmail,
    sender: options?.sender,
  });
  if (!organizerEmail) return null;

  const inPerson = isInPerson(client);
  const meetLink = inPerson ? '' : resolveSalesMeetLink(mergedCalendar, client);
  const sequence = Number(mergedCalendar?.inviteSequence);
  const inviteSequence = Number.isFinite(sequence) && sequence > 0 ? Math.trunc(sequence) : 0;
  const organizerName = sanitize(options?.organizerName)
    || sanitize(options?.sender?.name)
    || sanitize(options?.sender?.fullName)
    || 'Asoldi';
  const attendeeName = sanitize(client?.contactPerson) || sanitize(client?.businessName) || attendeeEmail;
  const duration = Number(options?.durationMinutes) > 0
    ? Math.trunc(Number(options.durationMinutes))
    : calendarDurationForMode(client?.meetingMode);
  const endMs = startMs + duration * 60 * 1000;
  const location = inPerson
    ? (sanitize(client?.meetingPlace) || 'Avtales nærmere')
    : (isRealMeetLink(meetLink) ? meetLink : (sanitize(mergedCalendar?.htmlLink) || 'Google Meet'));
  const summary = sanitize(options?.summary)
    || (inPerson
      ? `${sanitize(client?.businessName) || 'Kunde'} · Fysisk møte med Asoldi`
      : `${sanitize(client?.businessName) || 'Kunde'} · Online møte med Asoldi`);
  const description = [
    'Takk for at du booker møte med oss.',
    `Kontaktperson: ${sanitize(client?.contactPerson) || '—'}`,
    `Bedrift: ${sanitize(client?.businessName) || '—'}`,
    `Varighet: ca. ${CLIENT_MEETING_DURATION_MINUTES} minutter`,
    inPerson ? `Adresse: ${location}` : (isRealMeetLink(meetLink) ? `Google Meet: ${meetLink}` : `Sted: ${location}`),
    sanitize(mergedCalendar?.htmlLink) ? `Kalenderlenke: ${sanitize(mergedCalendar.htmlLink)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const icsLines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//Asoldi//Sales Meeting Invite//NO',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${escapeIcsText(buildInviteUid(mergedCalendar, client))}`,
    `DTSTAMP:${formatIcsDate(new Date().toISOString())}`,
    `DTSTART:${formatIcsDate(startIso)}`,
    `DTEND:${formatIcsDate(new Date(endMs).toISOString())}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
    `LOCATION:${escapeIcsText(location)}`,
    `ORGANIZER;CN=${escapeIcsParam(organizerName)}:mailto:${organizerEmail}`,
    `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=${escapeIcsParam(attendeeName)}:mailto:${attendeeEmail}`,
    `SEQUENCE:${inviteSequence}`,
    'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    sanitize(mergedCalendar?.htmlLink) ? `URL:${escapeIcsText(sanitize(mergedCalendar.htmlLink))}` : '',
    !inPerson && isRealMeetLink(meetLink) ? `X-GOOGLE-CONFERENCE:${escapeIcsText(meetLink)}` : '',
    'END:VEVENT',
    'END:VCALENDAR',
  ].filter(Boolean);

  return {
    method: 'REQUEST',
    filename: inPerson ? 'asoldi-fysisk-mote.ics' : 'asoldi-online-mote.ics',
    content: `${icsLines.join('\r\n')}\r\n`,
  };
}

export function buildOnlineCalendarInvite(client, calendar = {}, options = {}) {
  if (isInPerson(client)) return null;
  return buildSalesCalendarInvite(client, calendar, options);
}

/** The real page lives in lib/asoldi-unsubscribe.js (marketing unsubscribe); this keeps the old export working. */
export function renderSalesUnsubscribePage(options = {}) {
  return renderAsoldiUnsubscribePage({ state: 'email', ...options, clientId: '' });
}

export const EMAIL_MERGE_FIELDS = [
  { token: '{{firstName}}', label: 'Fornavn', sample: 'Damian' },
  { token: '{{fullName}}', label: 'Fullt navn', sample: 'Damian Hegdal Chapan' },
  { token: '{{businessName}}', label: 'Bedrift', sample: 'Asoldi' },
  { token: '{{meetingWhen}}', label: 'Møtetid (kort)', sample: '16.09.26 kl 14:00' },
  { token: '{{meetingSlot}}', label: 'Møtetid (emne)', sample: 'onsdag 16. sep kl 14:00' },
  { token: '{{workshopWhen}}', label: 'Workshop-tid (kort)', sample: '08.10.26 kl 14:00' },
  { token: '{{workshopSlot}}', label: 'Workshop-tid (emne)', sample: 'torsdag 8. okt kl 14:00' },
  { token: '{{workshopMeetLink}}', label: 'Workshop Meet-lenke', sample: 'https://meet.google.com/aaa-bbbb-ccc' },
  { token: '{{meetLink}}', label: 'Meet-lenke', sample: 'https://meet.google.com/aaa-bbbb-ccc' },
  { token: '{{mapsUrl}}', label: 'Kart-lenke', sample: 'https://www.google.com/maps/search/?api=1&query=Østre+berg+10' },
  { token: '{{websiteUrl}}', label: 'Nettside', sample: 'https://asoldi.com' },
  { token: '{{need}}', label: 'Behov fra samtalen', sample: 'nettside og synlighet' },
  { token: '{{meetingPlace}}', label: 'Møtested', sample: 'Østre berg 10' },
  { token: '{{orgNumber}}', label: 'Org. nr', sample: '934 327 497' },
  { token: '{{businessAddress}}', label: 'Forretningsadresse', sample: 'Østre berg 10, 7014 Trondheim' },
  { token: '{{signerName}}', label: 'Avsender', sample: 'Alexander' },
  { token: '{{signerEmail}}', label: 'Avsender-epost', sample: SIGNER_EMAIL },
  { token: '{{signerPhone}}', label: 'Telefon', sample: SIGNER_PHONE },
];

export function salesEmailMergeMap(client = {}, calendar = {}, sender = {}) {
  const meet = resolveSalesMeetLink(calendar, client);
  const workshopMeet = resolveWorkshopMeetLink(client);
  return {
    firstName: extractFirstName(client?.contactPerson),
    fullName: sanitize(client?.contactPerson),
    businessName: sanitize(client?.businessName) || 'bedriften din',
    meetingWhen: formatMeetingShort(client?.meetingAt),
    meetingSlot: formatMeetingSlot(client?.meetingAt),
    workshopWhen: formatMeetingShort(resolveWorkshopDueAt(client)),
    workshopSlot: formatMeetingSlot(resolveWorkshopDueAt(client)),
    workshopMeetLink: isRealMeetLink(workshopMeet) ? workshopMeet : '',
    meetLink: isInPerson(client) ? '' : (isRealMeetLink(meet) ? meet : sanitize(calendar?.htmlLink || '')),
    mapsUrl: buildMapsUrl(client),
    websiteUrl: websiteUrl(client),
    need: customNeedPhrase(client),
    meetingPlace: sanitize(client?.meetingPlace) || 'Avtales nærmere',
    orgNumber: formatOrgNumberForEmail(client?.orgNumber),
    businessAddress: sanitize(client?.businessAddress) || sanitize(client?.meetingPlace),
    signerName: signerFirstName(sender),
    signerEmail: sanitize(sender.fromEmail) || SIGNER_EMAIL,
    signerPhone: signerPhoneFor(sender),
  };
}

export function htmlToPlainText(html = '') {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function rewriteSalesEmailAssetsToHosted(html = '') {
  let next = String(html || '');
  const hostedBase = resolveSalesEmailAssetBase();
  for (const spec of Object.values(ASSET_FILES)) {
    const file = spec.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    next = next.replace(new RegExp(`cid:${spec.cid}\\b`, 'g'), `${hostedBase}/${spec.file}`);
    next = next.replace(
      new RegExp(`(?:https?:\\/\\/[^"'\\s]+)?\\/?email\\/sales\\/${file}`, 'g'),
      `${hostedBase}/${spec.file}`
    );
  }
  return next;
}

export function embedInlineEmailAssets(html = '') {
  return {
    html: rewriteSalesEmailAssetsToHosted(html),
    attachments: [],
  };
}

export const EMPTY_EMAIL_HTML = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background:#ffffff;">
  <tr>
    <td style="padding:32px 24px;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">
      <h1 style="margin:0 0 16px;font-size:24px;font-weight:normal;">Ny e-post</h1>
      <p style="margin:0 0 12px;">Hei {{firstName}},</p>
      <p style="margin:0;">Lim inn eller bygg malen her. Bruk flettefeltene til venstre.</p>
    </td>
  </tr>
</table>`;

