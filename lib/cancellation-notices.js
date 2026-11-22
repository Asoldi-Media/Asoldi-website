// The three notices a cancelling client gets: at the cancellation, NOTICE_LEAD_DAYS before the stop, and at
// the stop. The binding wording is the catalog's: the notice states the date and then repeats the contract
// lines of the cancellation clause ('general.cancellation', Norwegian), filled with the settings' grace days.
// No promise is written here that the catalog does not make. The sender runs through lib/email.js unless a
// test or a caller passes deps.sendEmail. Which notice is due, and the once-only stamps, are in
// lib/cancellation-stops.js.
import { getAutomationSettings } from '../data/automation-settings.js';
import { clauseById, fillText, legalParams } from './legal/catalog.js';

export const NOTICE_KINDS = Object.freeze(['cancelled', 'soon', 'stopped']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function dateNb(value) {
  const ms = Date.parse(text(value, 60));
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('nb-NO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Oslo' }).format(new Date(ms));
}

/** The catalog's contract lines for the end of the agreement, filled. */
export function cancellationClauseLines({ settings = null, language = 'nb' } = {}) {
  const clause = clauseById('general.cancellation');
  const lines = clause?.[language]?.contract || [];
  const params = legalParams(settings || getAutomationSettings());
  return lines.map((line) => fillText(line, params));
}

const INTRO = {
  cancelled: (d) => [
    'Vi har registrert oppsigelsen av abonnementet.',
    d.serviceEnds ? `Tjenestene løper som vanlig til ${d.serviceEnds}.` : '',
  ],
  soon: (d) => [
    d.serviceEnds ? `Tjenestene stopper ${d.serviceEnds}, ${d.inDays}.` : `Tjenestene stopper ${d.inDays}.`,
  ],
  stopped: (d) => [
    d.serviceEnds ? `Tjenestene ble stoppet ${d.serviceEnds}.` : 'Tjenestene er stoppet.',
  ],
};

const SUBJECT = {
  cancelled: () => 'Oppsigelsen er registrert',
  soon: (d) => `Tjenestene stopper ${d.inDays}`,
  stopped: () => 'Tjenestene er stoppet',
};

/** "om N dager" from the time left until the stop (N counted up, at least 1; 7 when the time is unknown). */
function inDaysText(serviceEndsAt, now) {
  const end = Date.parse(serviceEndsAt || '');
  const from = Number.isFinite(Number(now)) && now !== undefined && now !== '' ? Number(now) : NaN;
  if (!Number.isFinite(end) || !Number.isFinite(from)) return 'om 7 dager';
  const days = Math.max(1, Math.ceil((end - from) / 86_400_000));
  return days === 1 ? 'om 1 dag' : `om ${days} dager`;
}

/**
 * The notice mail for one client: { to, subject, text, kind }. The contract lines come from the catalog.
 * `serviceEndsAt` is the stop time (ISO).
 */
export function buildCancellationNotice(kind, client, { settings = null, serviceEndsAt = '', now } = {}) {
  if (!NOTICE_KINDS.includes(kind)) throw new Error(`unknown cancellation notice "${kind}"`);
  const name = text(client?.contactName || client?.businessName, 120);
  const detail = { serviceEnds: dateNb(serviceEndsAt), inDays: inDaysText(serviceEndsAt, now) };
  const intro = INTRO[kind](detail).filter(Boolean);
  const lines = cancellationClauseLines({ settings });
  const body = [
    name ? `Hei ${name},` : 'Hei,',
    '',
    ...intro,
    '',
    ...lines.map((line) => `- ${line}`),
    '',
    'Hilsen Asoldi',
  ].join('\n');
  return { kind, to: text(client?.contactEmail, 200), subject: SUBJECT[kind](detail), text: body };
}

/**
 * Sends one notice. Resolves { status: 'sent' | 'no-recipient' }. deps.sendEmail(message) is the transport.
 */
export async function sendCancellationNotice(kind, client, { now, settings = null, serviceEndsAt = '', deps = {} } = {}) {
  const message = buildCancellationNotice(kind, client, { settings, serviceEndsAt, now });
  if (!EMAIL_RE.test(message.to)) return { status: 'no-recipient' };
  const send = deps.sendEmail || (await import('./email.js')).sendEmail;
  await send({ to: message.to, subject: message.subject, text: message.text, salesClientId: text(client?.id, 80) });
  return { status: 'sent', at: new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString() };
}
