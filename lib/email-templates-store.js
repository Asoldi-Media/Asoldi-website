import { randomBytes } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { getDataFilePath, ensurePersistentDataDir, writeDataJson } from '../data/storage-path.js';
import {
  EMPTY_EMAIL_HTML,
  EMAIL_MERGE_FIELDS,
  buildSalesCalendarInvite,
  buildSalesLayoutEmail,
  buildSalesReminderEmail,
  buildSalesThankYouEmail,
  buildSalesWorkshopEmail,
  buildSalesIterationEmail,
  buildWorkshopReminderEmail,
  buildDataInnsamlingEmail,
  buildPostWorkshopEmail,
  buildPreWorkshopEmail,
  getSalesEmailPreviewClient,
  getSalesWorkshopPreviewClient,
  htmlToPlainText,
  resolveSalesEmailAssetBase,
  rewriteSalesEmailAssetsToHosted,
  salesEmailMergeMap,
} from './sales-email.js';
import { wrapSalesEmailHtmlDocument } from './sales-email-layout.js';
import { applyMerge, ensureSignerMergeTags, injectEmailPreheader, stripMarketingUnsubscribe, stripRetiredEmailPhrases } from './email-merge.js';
import { OFFER_TEMPLATE_KEY, buildContractOnlyEmail, buildOfferEmail } from './offer-email.js';
import { isReservedServiceTemplateKey } from './asoldi-unsubscribe.js';

const TEMPLATES_PATH = getDataFilePath('email-templates.json');
const DRAFTS_PATH = getDataFilePath('email-drafts.json');
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix = 'tpl') {
  return `${prefix}-${Date.now()}-${randomBytes(4).toString('hex')}`;
}

function sanitizeText(value = '') {
  return String(value ?? '').trim();
}

function readJson(path, fallback) {
  ensurePersistentDataDir();
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function normalizeTemplate(raw = {}) {
  const createdAt = sanitizeText(raw.createdAt) || nowIso();
  return {
    id: sanitizeText(raw.id) || makeId(),
    key: sanitizeText(raw.key),
    name: sanitizeText(raw.name) || 'Uten navn',
    subject: sanitizeText(raw.subject),
    preheader: sanitizeText(raw.preheader),
    html: stripMarketingUnsubscribe(stripRetiredEmailPhrases(ensureSignerMergeTags(String(raw.html || '')))),
    grapesProject: raw.grapesProject && typeof raw.grapesProject === 'object' ? raw.grapesProject : null,
    preset: Boolean(raw.preset),
    createdAt,
    updatedAt: sanitizeText(raw.updatedAt) || createdAt,
  };
}

function asoldiPresetHtml(builder, clientOverrides = {}) {
  const client = getSalesEmailPreviewClient(clientOverrides);
  return builder(client, client.calendar || {}, {
    mergeTags: true,
    assetBase: '/email/sales',
    previewVariant: 'desktop',
  });
}

function asoldiPresets() {
  const irlClient = { meetingMode: 'in-person' };
  const thankYou = asoldiPresetHtml(buildSalesThankYouEmail);
  const thankYouIrl = asoldiPresetHtml(buildSalesThankYouEmail, irlClient);
  const reminder3d = asoldiPresetHtml((client, calendar, options) => (
    buildSalesReminderEmail(client, calendar, '3d', options)
  ));
  const reminder3dIrl = asoldiPresetHtml((client, calendar, options) => (
    buildSalesReminderEmail(client, calendar, '3d', options)
  ), irlClient);
  const reminder24 = asoldiPresetHtml((client, calendar, options) => (
    buildSalesReminderEmail(client, calendar, '24h', options)
  ));
  const reminder24Irl = asoldiPresetHtml((client, calendar, options) => (
    buildSalesReminderEmail(client, calendar, '24h', options)
  ), irlClient);
  const reminder1h = asoldiPresetHtml((client, calendar, options) => (
    buildSalesReminderEmail(client, calendar, '1h', options)
  ));
  const reminder1hIrl = asoldiPresetHtml((client, calendar, options) => (
    buildSalesReminderEmail(client, calendar, '1h', options)
  ), irlClient);
  const workshopMeet = asoldiPresetHtml((client, calendar, options) => (
    buildSalesWorkshopEmail(client, calendar, { ...options, workshop: { format: 'mote' } })
  ));
  const workshopSms = asoldiPresetHtml((client, calendar, options) => (
    buildSalesWorkshopEmail(client, calendar, { ...options, workshop: { format: 'sms-ring' } })
  ));
  const iterationMeet = asoldiPresetHtml((client, calendar, options) => (
    buildSalesIterationEmail(client, calendar, options)
  ));
  const workshopReminder3d = asoldiPresetHtml((client, calendar, options) => (
    buildWorkshopReminderEmail(client, calendar, '3d', { ...options, workshop: { format: 'mote' } })
  ));
  const workshopReminder24h = asoldiPresetHtml((client, calendar, options) => (
    buildWorkshopReminderEmail(client, calendar, '24h', { ...options, workshop: { format: 'mote' } })
  ));
  const dataInnsamling1 = asoldiPresetHtml((client, calendar, options) => (
    buildDataInnsamlingEmail(client, calendar, 1, {
      ...options,
      needLines: [{ title: 'Logo', detail: 'Logo i høy oppløsning' }],
    })
  ));
  const dataInnsamling2 = asoldiPresetHtml((client, calendar, options) => (
    buildDataInnsamlingEmail(client, calendar, 2, {
      ...options,
      needLines: [{ title: 'Logo', detail: 'Logo i høy oppløsning' }],
    })
  ));
  const demoNeeds = [{ title: 'Logo', detail: 'Logo i høy oppløsning' }, { title: 'Hovedbilde', detail: 'Mangler' }];
  const preWorkshop = asoldiPresetHtml((client, calendar, options) => (
    buildPreWorkshopEmail(client, calendar, { ...options, hasTime: false, needLines: demoNeeds })
  ));
  const preWorkshopTimed = asoldiPresetHtml((client, calendar, options) => (
    buildPreWorkshopEmail(getSalesWorkshopPreviewClient(), calendar, {
      ...options,
      hasTime: true,
      needLines: demoNeeds,
    })
  ));
  const offer = buildOfferEmailForClient(getSalesEmailPreviewClient(), {}, { assetBase: '/email/sales', previewVariant: 'desktop' });
  return [
    {
      key: 'thank-you',
      name: 'Bekreftelse — online møte',
      subject: thankYou.subject,
      preheader: 'Vi har satt av tid til {{businessName}} — Meet-lenken er her.',
      html: thankYou.html,
      preset: true,
    },
    {
      key: 'thank-you-in-person',
      name: 'Bekreftelse — fysisk møte',
      subject: thankYouIrl.subject,
      preheader: 'Vi har satt av tid til {{businessName}} — adressen er i e-posten.',
      html: thankYouIrl.html,
      preset: true,
    },
    {
      key: 'workshop',
      name: 'Workshop — Meet',
      subject: workshopMeet.subject,
      preheader: 'Vi har satt av 30 min til {{businessName}} — Meet-lenken er her.',
      html: workshopMeet.html,
      preset: true,
    },
    {
      key: 'workshop-sms-ring',
      name: 'Workshop — SMS/ring',
      subject: workshopSms.subject,
      preheader: 'Vi har satt av 30 min til {{businessName}}. Workshopen er på telefon eller SMS — du trenger ikke å logge inn i Meet.',
      html: workshopSms.html,
      preset: true,
    },
    {
      key: 'iteration',
      name: 'Iterasjonsmøte — Meet',
      subject: iterationMeet.subject,
      preheader: 'Vi har satt av 30 min til {{businessName}} — Meet-lenken er her.',
      html: iterationMeet.html,
      preset: true,
    },
    {
      key: 'workshop-reminder-3d',
      name: 'Workshop-påminnelse 3 dager',
      subject: workshopReminder3d.subject,
      preheader: 'Workshopen starter om 3 dager.',
      html: workshopReminder3d.html,
      preset: true,
    },
    {
      key: 'workshop-reminder-24h',
      name: 'Workshop-påminnelse 24 timer',
      subject: workshopReminder24h.subject,
      preheader: 'Workshopen starter om 24 timer.',
      html: workshopReminder24h.html,
      preset: true,
    },
    {
      key: 'data-innsamling-1',
      name: 'Datainnsamling — første e-post',
      subject: dataInnsamling1.subject,
      preheader: 'Dette trenger vi fra dere for å ferdigstille nettsiden.',
      html: dataInnsamling1.html,
      preset: true,
    },
    {
      key: 'data-innsamling-2',
      name: 'Datainnsamling — påminnelse',
      subject: dataInnsamling2.subject,
      preheader: 'Påminnelse om innhold vi fortsatt trenger til nettsiden.',
      html: dataInnsamling2.html,
      preset: true,
    },
    {
      key: 'pre-workshop',
      name: 'Før workshop — mangler tid',
      subject: preWorkshop.subject,
      preheader: 'Dette trenger vi før workshopen — svar med når dere har tid.',
      html: preWorkshop.html,
      preset: true,
    },
    {
      key: 'pre-workshop-timed',
      name: 'Før workshop — tid bekreftet',
      subject: preWorkshopTimed.subject,
      preheader: 'Workshop bekreftet, pluss det vi fortsatt trenger før møtet.',
      html: preWorkshopTimed.html,
      preset: true,
    },
    {
      key: 'reminder-3d',
      name: 'Påminnelse 3 dager — online',
      subject: reminder3d.subject,
      preheader: 'Møtet starter om 3 dager.',
      html: reminder3d.html,
      preset: true,
    },
    {
      key: 'reminder-3d-in-person',
      name: 'Påminnelse 3 dager — fysisk',
      subject: reminder3dIrl.subject,
      preheader: 'Møtet starter om 3 dager.',
      html: reminder3dIrl.html,
      preset: true,
    },
    {
      key: 'reminder-24h',
      name: 'Påminnelse 24 timer — online',
      subject: reminder24.subject,
      preheader: 'Møtet starter om 24 timer.',
      html: reminder24.html,
      preset: true,
    },
    {
      key: 'reminder-24h-in-person',
      name: 'Påminnelse 24 timer — fysisk',
      subject: reminder24Irl.subject,
      preheader: 'Møtet starter om 24 timer.',
      html: reminder24Irl.html,
      preset: true,
    },
    {
      key: 'reminder-1h',
      name: 'Påminnelse 1 time — online',
      subject: reminder1h.subject,
      preheader: 'Møtet starter om 1 time.',
      html: reminder1h.html,
      preset: true,
    },
    {
      key: 'reminder-1h-in-person',
      name: 'Påminnelse 1 time — fysisk',
      subject: reminder1hIrl.subject,
      preheader: 'Møtet starter om 1 time.',
      html: reminder1hIrl.html,
      preset: true,
    },
    {
      key: OFFER_TEMPLATE_KEY,
      name: 'Tilbud — nettside',
      subject: offer.subject,
      preheader: offer.preheader,
      html: offer.html,
      preset: true,
    },
  ].map((row) => normalizeTemplate({ ...row, id: `preset-${row.key}` }));
}

function readTemplates() {
  const stored = readJson(TEMPLATES_PATH, null);
  const list = Array.isArray(stored) ? stored.map(normalizeTemplate) : [];
  const keys = new Set(list.map((row) => row.key).filter(Boolean));
  let changed = !Array.isArray(stored);
  for (const preset of asoldiPresets()) {
    if (!keys.has(preset.key)) {
      list.push(preset);
      changed = true;
      continue;
    }
    const index = list.findIndex((row) => row.key === preset.key);
    if (index === -1) continue;
    const existing = list[index];
    if (existing.preset && !existing.grapesProject && (
      existing.html !== preset.html
      || existing.subject !== preset.subject
      || existing.preheader !== preset.preheader
    )) {
      list[index] = {
        ...existing,
        html: preset.html,
        subject: preset.subject,
        preheader: preset.preheader,
        updatedAt: nowIso(),
      };
      changed = true;
    }
  }
  if (changed) writeDataJson(TEMPLATES_PATH, list);
  return list;
}

function writeTemplates(list) {
  writeDataJson(TEMPLATES_PATH, list.map(normalizeTemplate));
}

export function listEmailTemplates() {
  return readTemplates().sort((a, b) => a.name.localeCompare(b.name, 'nb'));
}

export function getEmailTemplateById(id) {
  const target = sanitizeText(id);
  return readTemplates().find((row) => row.id === target || row.key === target) || null;
}

export function saveEmailTemplate(input = {}) {
  const list = readTemplates();
  const incoming = normalizeTemplate({
    ...input,
    id: sanitizeText(input.id) || makeId(),
    updatedAt: nowIso(),
  });
  if (!incoming.name) return { ok: false, error: 'Name is required' };
  if (!incoming.html) incoming.html = EMPTY_EMAIL_HTML;
  const index = list.findIndex((row) => row.id === incoming.id);
  const existing = index === -1 ? null : list[index];
  // Only asoldiPresets() rows are presets, and only they hold the service keys (marketing unsubscribe: the
  // unsubscribe guard treats a preset service template as service mail, anything else as marketing).
  incoming.preset = Boolean(existing?.preset);
  if (existing?.preset) incoming.key = existing.key;
  else if (isReservedServiceTemplateKey(incoming.key)) incoming.key = '';
  if (index === -1) {
    incoming.createdAt = nowIso();
    list.push(incoming);
  } else {
    incoming.createdAt = existing.createdAt;
    list[index] = incoming;
  }
  writeTemplates(list);
  return { ok: true, template: incoming };
}

export function importEmailTemplate({ name, subject, preheader, html, grapesProject, key } = {}) {
  const cleanedHtml = String(html || '').trim();
  if (!cleanedHtml) return { ok: false, error: 'HTML is required' };
  return saveEmailTemplate({
    key,
    name: name || 'Importert mal',
    subject: subject || '',
    preheader: preheader || '',
    html: cleanedHtml,
    grapesProject: grapesProject || null,
    preset: false,
  });
}

export function deleteEmailTemplate(id) {
  const list = readTemplates();
  const next = list.filter((row) => row.id !== id && row.key !== id);
  if (next.length === list.length) return { ok: false, error: 'Template not found' };
  writeTemplates(next);
  return { ok: true };
}

function readDrafts() {
  const now = Date.now();
  const rows = (readJson(DRAFTS_PATH, []) || []).filter((row) => {
    const created = Date.parse(row?.createdAt || 0);
    return Number.isFinite(created) && now - created < DRAFT_TTL_MS;
  });
  return rows;
}

function writeDrafts(rows) {
  writeDataJson(DRAFTS_PATH, rows);
}

export function saveEmailDraft(input = {}) {
  const drafts = readDrafts();
  const draft = {
    id: sanitizeText(input.id) || makeId('draft'),
    clientId: sanitizeText(input.clientId),
    templateId: sanitizeText(input.templateId),
    templateKey: sanitizeText(input.templateKey),
    to: sanitizeText(input.to),
    subject: sanitizeText(input.subject),
    preheader: sanitizeText(input.preheader),
    html: String(input.html || ''),
    createdAt: nowIso(),
  };
  const index = drafts.findIndex((row) => row.id === draft.id);
  if (index === -1) drafts.push(draft);
  else drafts[index] = draft;
  writeDrafts(drafts);
  return draft;
}

export function getEmailDraft(id) {
  const target = sanitizeText(id);
  return readDrafts().find((row) => row.id === target) || null;
}

/** Short in-meeting mail: contract sign link, no transcript-filled letter. */
export function buildContractOnlyEmailForClient(client, { sender = {}, attached = false, contractUrl = '' } = {}) {
  return buildContractOnlyEmail({
    client,
    sender,
    attached,
    contractUrl,
    mergeTags: true,
    layout: buildSalesLayoutEmail,
    layoutOptions: { embed: false, assetBase: resolveSalesEmailAssetBase(), sender },
  });
}

/**
 * Offer email with merge tags. `offer` = { products, nuances } from data/sales-offers.js (may be empty).
 */
export function buildOfferEmailForClient(client, offer = {}, layoutOptions = {}) {
  return buildOfferEmail({
    client,
    products: Array.isArray(offer?.products) ? offer.products : [],
    alternatives: Array.isArray(offer?.alternatives) ? offer.alternatives : [],
    nuances: offer?.nuances || {},
    mvaIncluded: Boolean(offer?.mvaIncluded),
    billing: offer?.billing === 'once' ? 'once' : 'month',
    oneTimeFees: Array.isArray(offer?.oneTimeFees) ? offer.oneTimeFees : [],
    sender: layoutOptions.sender || {},
    mergeTags: true,
    layout: buildSalesLayoutEmail,
    layoutOptions: { embed: false, assetBase: layoutOptions.assetBase || resolveSalesEmailAssetBase(), previewVariant: layoutOptions.previewVariant },
    tierId: offer?.tierId || '',
    dueDate: offer?.dueDate || '',
  });
}

export function isOfferEmailTemplate(templateKey = '') {
  return sanitizeText(templateKey).toLowerCase() === OFFER_TEMPLATE_KEY;
}

function generatedEmail(client, templateKey, sender = {}, extra = {}) {
  const calendar = client?.calendar || {};
  const options = { embed: false, assetBase: resolveSalesEmailAssetBase(), sender };
  const key = sanitizeText(templateKey).toLowerCase();
  if (key === OFFER_TEMPLATE_KEY) {
    return buildOfferEmailForClient(client, extra.offer || {}, { sender });
  }
  if (key.startsWith('workshop-reminder')) {
    const kind = key.includes('3d') ? '3d' : '24h';
    return buildWorkshopReminderEmail(client, calendar, kind, options);
  }
  // The post-workshop mail is built only for a caller that passes its gate lines (the delivery
  // emails); without them these keys keep their old meaning.
  if (extra.postWorkshop && isPostWorkshopEmailTemplate(key)) {
    return buildPostWorkshopEmail(client, {
      ...options,
      ...extra.postWorkshop,
      ready: key === 'post-workshop-ready' || extra.postWorkshop.ready === true,
    });
  }
  if (key.startsWith('data-innsamling')) {
    return buildDataInnsamlingEmail(client, calendar, key.includes('2') ? 2 : 1, {
      ...options,
      needLines: extra.needLines || options.needLines || [],
    });
  }
  if (isPreWorkshopEmailTemplate(key)) {
    return buildPreWorkshopEmail(client, calendar, {
      ...options,
      hasTime: key === 'pre-workshop-timed',
      needLines: extra.needLines || options.needLines || [{ title: 'Logo', detail: 'Logo i høy oppløsning' }],
    });
  }
  if (isWorkshopEmailTemplate(key)) {
    const workshop = key === 'workshop-sms-ring' ? { format: 'sms-ring' } : {};
    return buildSalesWorkshopEmail(client, calendar, {
      ...options,
      ...(Object.keys(workshop).length ? { workshop } : {}),
    });
  }
  if (isIterationEmailTemplate(key)) {
    return buildSalesIterationEmail(client, calendar, options);
  }
  const source = key.includes('in-person')
    ? { ...client, meetingMode: 'in-person', meetingDurationMinutes: Number(client?.meetingDurationMinutes) || 30 }
    : client;
  if (key.includes('1h')) return buildSalesReminderEmail(source, calendar, '1h', options);
  if (key.includes('3d') || key.includes('72h')) return buildSalesReminderEmail(source, calendar, '3d', options);
  if (key.includes('reminder') || key === '24h') {
    return buildSalesReminderEmail(source, calendar, '24h', options);
  }
  return buildSalesThankYouEmail(source, calendar, options);
}

export function isReminderEmailTemplate(templateKey = '') {
  const key = sanitizeText(templateKey).toLowerCase();
  if (key.startsWith('workshop-') || key.startsWith('data-innsamling')) return false;
  return key.includes('1h')
    || key.includes('3d')
    || key.includes('72h')
    || key.includes('reminder')
    || key === '24h';
}

export function isWorkshopReminderEmailTemplate(templateKey = '') {
  return sanitizeText(templateKey).toLowerCase().startsWith('workshop-reminder');
}

export function isDataInnsamlingEmailTemplate(templateKey = '') {
  return sanitizeText(templateKey).toLowerCase().startsWith('data-innsamling');
}

/** post-workshop and post-workshop-ready: the mail two hours after the workshop (delivery emails only). */
export function isPostWorkshopEmailTemplate(templateKey = '') {
  const key = sanitizeText(templateKey).toLowerCase();
  return key === 'post-workshop' || key === 'post-workshop-ready';
}

export function isPreWorkshopEmailTemplate(templateKey = '') {
  const key = sanitizeText(templateKey).toLowerCase();
  return key === 'pre-workshop' || key === 'pre-workshop-timed';
}

export function isWorkshopEmailTemplate(templateKey = '') {
  const key = sanitizeText(templateKey).toLowerCase();
  if (isWorkshopReminderEmailTemplate(key)) return false;
  return key === 'workshop' || key.startsWith('workshop-');
}

export function isIterationEmailTemplate(templateKey = '') {
  const key = sanitizeText(templateKey).toLowerCase();
  return key === 'iteration' || key.startsWith('iteration-');
}

export function isThankYouEmailTemplate(templateKey = '') {
  return !isReminderEmailTemplate(templateKey)
    && !isWorkshopEmailTemplate(templateKey)
    && !isWorkshopReminderEmailTemplate(templateKey)
    && !isDataInnsamlingEmailTemplate(templateKey)
    && !isPreWorkshopEmailTemplate(templateKey)
    && !isIterationEmailTemplate(templateKey);
}

/** Sales meeting confirmation / 3d / 24h / 1h only. Desk and workshop mails stamp elsewhere. */
export function shouldMarkSalesReminderSent(templateKey = '') {
  return isThankYouEmailTemplate(templateKey) || isReminderEmailTemplate(templateKey);
}

export function shouldAttachCalendarInvite(templateKey = '', options = {}) {
  if (isWorkshopEmailTemplate(templateKey) || isIterationEmailTemplate(templateKey)) return false;
  if (isWorkshopReminderEmailTemplate(templateKey) || isDataInnsamlingEmailTemplate(templateKey) || isPreWorkshopEmailTemplate(templateKey)) {
    return false;
  }
  if (options.attachInvite === false) return false;
  if (options.attachInvite === true) return true;
  if (isOfferEmailTemplate(templateKey)) return false;
  return !isReminderEmailTemplate(templateKey);
}

export function mergeFieldsMeta() {
  return EMAIL_MERGE_FIELDS;
}

export function composeEmailForClient(client, templateKey = 'thank-you', composed = null, options = {}) {
  const key = sanitizeText(templateKey) || 'thank-you';
  const sender = options.sender || {};
  const generated = generatedEmail(client, key, sender, { offer: options.offer, needLines: options.needLines, postWorkshop: options.postWorkshop });
  const template = getEmailTemplateById(key);
  const values = salesEmailMergeMap(client, client?.calendar || {}, sender);
  const customHtml = String(composed?.html || '').trim();
  const htmlRaw = stripMarketingUnsubscribe(stripRetiredEmailPhrases(ensureSignerMergeTags(
    customHtml || generated.html || template?.html || ''
  )));
  const subjectRaw = String(composed?.subject || generated.subject || template?.subject || '');
  const preheaderRaw = String(composed?.preheader || template?.preheader || '');
  const html = applyMerge(htmlRaw, values, { escapeHtml: true });
  const subject = applyMerge(subjectRaw, values, { escapeHtml: false });
  const preheader = applyMerge(preheaderRaw, values, { escapeHtml: false });
  const withPreheader = injectEmailPreheader(html, preheader);
  const hostedHtml = rewriteSalesEmailAssetsToHosted(withPreheader);
  const invite = shouldAttachCalendarInvite(key, options)
    ? buildSalesCalendarInvite(client, client?.calendar || {}, {
      sender,
      organizerEmail: options.organizerEmail,
      organizerName: options.organizerName || sender.name || sender.fullName,
    })
    : null;
  return {
    template,
    generated,
    merged: {
      subject,
      preheader,
      html,
    },
    message: {
      ...generated,
      from: sender.from || generated.from,
      replyTo: sender.replyTo || generated.replyTo,
      subject,
      html: wrapSalesEmailHtmlDocument({ title: subject, html: hostedHtml }),
      text: htmlToPlainText(html),
      attachments: [],
      icalEvent: invite || generated.icalEvent || undefined,
    },
    mergeFields: EMAIL_MERGE_FIELDS,
    values,
  };
}

