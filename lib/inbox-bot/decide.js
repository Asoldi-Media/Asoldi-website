import { deepseekChatJson, isDeepseekConfigured } from '../deepseek.js';
import { freshReplyText } from './thread.js';
import { formatMeetingDate } from '../sales-email.js';
import { osloCalendarYmd } from '../website-due.js';
import { bookedMeetingAt } from './meeting.js';
import { INBOX_REQUESTS, looksLikeWalkAway } from './intent.js';
import { ASOLDI_DECIDE_RULES, ASOLDI_INBOX_BRIEF } from '../../packages/suite/harness/asoldi/inbox.js';

const REQUESTS = new Set(INBOX_REQUESTS);

export { ASOLDI_INBOX_BRIEF, looksLikeWalkAway };

/** Requests that change the card (book, void) and the families the AI must agree with before we act. */
const FAMILY = {
  reschedule: 'move',
  reschedule_day: 'move',
  cancel: 'move',
  call: 'later',
  not_now: 'later',
  not_interested: 'no',
  confirm: 'quiet',
  empty: 'quiet',
  question: 'answer',
  info: 'answer',
  contract: 'person',
  other: 'person',
  unclear: 'person',
};

const ACTING = new Set(['move', 'later', 'no']);

function compact(value = '') {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/** Drop template leftovers the model still sometimes adds. */
export function polishInboxReply(text = '') {
  return String(text || '')
    .replace(/\s*Møtet er \d+\s*minutter\.?/gi, '')
    .replace(/\s*Det er et kort møte\s*\([^)]*\)[^.]*\./gi, '')
    .replace(/\s*\(?ca\.?\s*30\s*min(?:utter)?\)?\.?/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+\./g, '.')
    .trim();
}

export function alreadyTriedReschedule(client = {}) {
  return (Array.isArray(client?.nextActions) ? client.nextActions : []).some((row) => (
    !row?.doneAt && (row.presetKey === 'findMeetingTime' || /ny møtetid|finn møtetid/i.test(row.name || ''))
  ));
}

/** The meeting the card holds right now (nothing once the time is no longer agreed). */
export function clientMeetingAt(client = {}) {
  return bookedMeetingAt(client);
}

function todayNb(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return new Intl.DateTimeFormat('nb-NO', {
    timeZone: 'Europe/Oslo', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(date);
}

export function clientWriteSnapshot(client = {}, { now = new Date() } = {}) {
  const meetingAt = clientMeetingAt(client);
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const passed = Boolean(meetingAt) && Date.parse(meetingAt) < nowMs;
  return {
    businessName: client.businessName || '',
    contactPerson: client.contactPerson || '',
    meetingMode: client.meetingMode || 'online',
    bookedMeeting: meetingAt && !passed ? formatMeetingDate(meetingAt) : '',
    meetingPassed: passed,
    meetLink: meetingAt && !passed ? String(client.calendar?.meetLink || client.calendar?.confirmedMeetLink || '') : '',
    notes: compact(client.notes).slice(0, 400),
  };
}

export function threadForDecision(message = {}) {
  const fresh = freshReplyText(message.text);
  const full = compact(message.text).slice(0, 2500);
  return {
    subject: String(message.subject || ''),
    fresh,
    thread: full === compact(fresh) ? '' : full,
  };
}

const WEEKDAY_NAMES = {
  mandag: 1, tirsdag: 2, onsdag: 3, torsdag: 4, fredag: 5, lørdag: 6, søndag: 0,
  monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 0,
};
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'mai', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'des'];
const DAY_WORD_RE = /(?<![\p{L}\p{N}])(mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(\d{1,2})\.\s*(jan|feb|mar|apr|mai|may|jun|jul|aug|sep|okt|oct|nov|des|dec)\p{L}*\.?/giu;
const CLOCK_RE = /(?<![\p{L}\p{N}])kl\.?\s*(\d{1,2})(?:[:.](\d{2}))?|(?<![\p{L}\p{N}.])(\d{1,2})[:.](\d{2})(?![\p{N}])/giu;

/** Oslo weekday, day of month, month and HH:MM of an allowed time. */
function slotFacts(iso = '') {
  const date = new Date(iso);
  const part = (options) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Oslo', ...options }).format(date);
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part({ weekday: 'short' }));
  return {
    weekday,
    dom: Number(part({ day: 'numeric' })),
    month: Number(part({ month: 'numeric' })),
    hm: part({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
  };
}

/** A weekday or "6. mars" in a reply → what it must match. */
function dayMention(match) {
  if (match[1]) return { weekday: WEEKDAY_NAMES[match[1].toLowerCase()] };
  const short = match[3].toLowerCase().replace('may', 'mai').replace('oct', 'okt').replace('dec', 'des');
  return { dom: Number(match[2]), month: MONTH_NAMES.indexOf(short) + 1 };
}

function factsMatch(facts, want = {}) {
  if (want.weekday != null && facts.weekday !== want.weekday) return false;
  if (want.dom != null && facts.dom !== want.dom) return false;
  if (want.month && facts.month !== want.month) return false;
  if (want.hm && facts.hm !== want.hm) return false;
  return true;
}

/**
 * The model may only name days and clock times we offer or the meeting already booked (Oslo day and
 * HH:MM together); anything else drops its reply.
 */
export function replyTimesMatch(text = '', slots = []) {
  const body = String(text || '');
  const allowed = slots.filter((iso) => Number.isFinite(Date.parse(iso))).map(slotFacts);
  const days = [...body.matchAll(DAY_WORD_RE)].map((match) => ({ at: match.index, end: match.index + match[0].length, want: dayMention(match) }));
  if (days.some((day) => !allowed.some((facts) => factsMatch(facts, day.want)))) return false;
  for (const match of body.matchAll(CLOCK_RE)) {
    const hour = String(match[1] ?? match[3]).padStart(2, '0');
    const minute = String(match[2] ?? match[4] ?? '00').padStart(2, '0');
    // The nearest day named just before the clock, in the same sentence, belongs to it.
    const near = days.filter((day) => day.end <= match.index && match.index - day.end <= 40
      && !/[.!?\n]/.test(body.slice(day.end, match.index))).pop();
    const want = { ...(near?.want || {}), hm: `${hour}:${minute}` };
    if (!allowed.some((facts) => factsMatch(facts, want))) return false;
  }
  return true;
}

/** "klokka 14", "14-tiden", "2 pm": time words the checks above cannot verify. */
const LOOSE_TIME_RE = /(?<![\p{L}])klokk(?:a|en)\s*\d|\d+\s*-?\s*tiden(?![\p{L}])|\d\s*(?:am|pm)(?![\p{L}])/iu;
const PRICE_RE = /\d[\d\s.,]*\s*(?:kr\.?|kroner|nok|,-)(?![\p{L}])|(?<![\p{L}])(?:kr|nok)\.?\s*\d|(?<![\p{L}])kroner(?![\p{L}])|\d,-/iu;
/** The model never claims it moved, booked, set up, cancelled or confirmed anything; the code does that. */
const CLAIM_RE = /(?<![\p{L}])(?:flyttet|booket|satt\s+opp|avlyst|bekreftet)(?![\p{L}])/iu;
const DOMAIN_RE = /(?<![\p{L}\p{N}@.-])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:no|com|net|io|org|se|dk|app|me|info)(?![\p{L}\p{N}])/iu;

/** Prices, claims, contract promises, unverified times and links we did not give are never sent from a model reply. */
export function replyIsSafe(text = '', { allowedTimes = [], meetLink = '' } = {}) {
  const body = String(text || '');
  if (body.length < 12 || body.length > 900) return false;
  if (!replyTimesMatch(body, allowedTimes)) return false;
  if (LOOSE_TIME_RE.test(body) || PRICE_RE.test(body) || CLAIM_RE.test(body)) return false;
  if (/(?<![\p{L}])(?:signert|kontrakten er|faktura|rabatt)(?![\p{L}])/iu.test(body)) return false;
  if (/@/.test(body)) return false;
  const links = body.match(/https?:\/\/\S+/g) || [];
  if (!links.every((link) => meetLink && link.replace(/[).,]+$/, '') === meetLink)) return false;
  const withoutLinks = body.replace(/https?:\/\/\S+/g, ' ');
  return !DOMAIN_RE.test(withoutLinks);
}

/**
 * Heuristic request + AI opinion → what we do. The AI writes replies and can veto an action
 * (book, void, follow-up) it disagrees with; it can never start one, and never turns a mail a
 * person must answer into an automatic reply. The subject is always ours ("Re: …"), never the model's.
 */
export function mergeWriteDecision(heuristic = {}, ai = {}, { allowedTimes = [], meetLink = '' } = {}) {
  const request = REQUESTS.has(heuristic.request) ? heuristic.request : 'other';
  const aiRequest = REQUESTS.has(ai?.request) ? ai.request : '';
  const next = {
    request,
    needsHuman: FAMILY[request] === 'person',
    reason: heuristic.reason || '',
    reply: '',
    checkupNote: compact(ai?.checkupNote || ai?.note).slice(0, 300),
  };
  if (aiRequest && aiRequest !== request) {
    const mine = FAMILY[request];
    const theirs = FAMILY[aiRequest];
    if (ACTING.has(mine) && ACTING.has(theirs)) {
      // Same kind of change (move, later, no): the words decide which.
    } else if (mine === 'answer' && theirs === 'later') {
      // "Hva gjelder dette?" read as "call me": answering the question is still right, and changes nothing.
    } else if (ACTING.has(mine)) {
      next.request = 'unclear';
      next.needsHuman = true;
      next.reason = `ai-disagrees:${aiRequest}`;
    } else if (!ACTING.has(mine) && ACTING.has(theirs)) {
      // The words did not clearly say so; a person decides before anything moves. A mail already meant
      // for a person keeps its own specific reason ("time-unclear"), which says more than the AI's guess.
      const ownReason = mine === 'person' && next.reason && next.reason !== 'unclear';
      next.request = 'unclear';
      next.needsHuman = true;
      next.reason = ownReason ? next.reason : `ai-sees:${aiRequest}`;
    } else if (mine === 'answer' && theirs === 'person') {
      next.request = aiRequest;
      next.needsHuman = true;
      next.reason = aiRequest === 'contract' ? 'question:contract' : 'unclear';
    }
  }
  const reply = polishInboxReply(ai?.reply);
  if (reply && replyIsSafe(reply, { allowedTimes, meetLink })) next.reply = reply;
  return next;
}

/** The AI was meant to check a card change but did not answer: a person decides instead. */
function aiUnavailable(fallback) {
  return { ...fallback, request: 'unclear', needsHuman: true, reason: 'ai-unavailable', reply: '' };
}

export async function decideInboxWrite({
  client,
  message,
  heuristic,
  history = [],
  now = new Date(),
  decideAi,
  offerTimes = [],
} = {}) {
  const snapshot = clientWriteSnapshot(client, { now });
  const booked = clientMeetingAt(client);
  const allowedTimes = [...offerTimes, ...(booked ? [booked] : [])];
  const fallback = mergeWriteDecision(heuristic, {}, { allowedTimes, meetLink: snapshot.meetLink });
  const runAi = decideAi || (isDeepseekConfigured() ? callDecideAi : null);
  // No AI at all: the words alone decide. With an AI configured, a card change waits for its answer.
  if (!runAi) return fallback;
  const acting = ACTING.has(FAMILY[fallback.request]);
  const nowDate = now instanceof Date ? now : new Date(now);
  try {
    const ai = await runAi({
      today: todayNb(nowDate),
      todayYmd: osloCalendarYmd(nowDate.toISOString()),
      client: snapshot,
      thread: threadForDecision(message),
      request: heuristic.request,
      offerTimes: offerTimes.map((iso) => formatMeetingDate(iso)),
      history: history.slice(-8),
    });
    if (acting && !REQUESTS.has(ai?.request)) return aiUnavailable(fallback);
    return mergeWriteDecision(heuristic, ai || {}, { allowedTimes, meetLink: snapshot.meetLink });
  } catch {
    return acting ? aiUnavailable(fallback) : fallback;
  }
}

async function callDecideAi(payload) {
  return deepseekChatJson({
    temperature: 0.2,
    maxTokens: 600,
    system: `${ASOLDI_INBOX_BRIEF}

${ASOLDI_DECIDE_RULES}`,
    user: JSON.stringify(payload),
  });
}
