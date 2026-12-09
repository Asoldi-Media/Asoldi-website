/**
 * Rank report from a site document. Pure: no I/O, and the clock is only the `now` argument.
 * Day counts match rankCadenceDays on the default settings: tier-2-seo 14, tier-3-ecommerce 7.
 * A place is kept as a number. A missing place is "not ranked", and change is the rounded tenth
 * of the current place minus the rounded tenth of the earlier place (a lower place is a negative
 * change). Counts use søk only.
 */
import { createHash } from 'node:crypto';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TIME_MS = 8.64e15;
const REPORT_EVERY_DAYS = Object.freeze({
  'tier-2-seo': 14,
  'tier-3-ecommerce': 7,
});
const NOT_RANKED = 'not ranked';
const MAX_TEXT_CHARS = 6000;
const MAX_SUBJECT_CHARS = 150;
const MAX_LINES = 40;
const DEFAULT_WINDOW_DAYS = 14;
const MIN_WINDOW_DAYS = 1;
const MAX_WINDOW_DAYS = 3650;
const MONTH_RE = /^\d{4}-\d{2}$/;
const NAIVE_TIME = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;
const DISCLAIMER = 'Dette er en måling av plass i søk og på kart. Den beskriver bare det som er målt.';

// No zone means UTC, so one text is one instant on every machine.
function asUtc(value) {
  const text = value.trim();
  if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(text)) return text;
  const match = NAIVE_TIME.exec(text);
  if (!match) return text;
  return `${match[1]}T${match[2] || '00:00:00'}Z`;
}

function timeMs(value) {
  let ms = NaN;
  if (typeof value === 'number') ms = value;
  else if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'string' && value.trim()) ms = Date.parse(asUtc(value));
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_TIME_MS) return NaN;
  return ms;
}

function iso(ms) {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_TIME_MS) return null;
  return new Date(ms).toISOString();
}

function oneLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function keywordName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function compareText(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function windowDaysOf(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_WINDOW_DAYS;
  if (n < MIN_WINDOW_DAYS) return MIN_WINDOW_DAYS;
  if (n > MAX_WINDOW_DAYS) return MAX_WINDOW_DAYS;
  return n;
}

/** A stored place. Zero and anything that is not a positive finite number is not a place. */
function asPlace(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return NOT_RANKED;
  return value;
}

function readPosition(channel) {
  if (typeof channel === 'number') return channel;
  if (!channel || typeof channel !== 'object') return null;
  return channel.position;
}

function roundTenth(value) {
  return Math.round(value * 10) / 10;
}

function channel(nowRaw, beforeRaw) {
  const now = asPlace(nowRaw);
  const before = asPlace(beforeRaw);
  let change = null;
  if (typeof now === 'number' && typeof before === 'number') {
    // Same tenth the notice prints, so the word matches the shown numbers.
    const rounded = roundTenth(roundTenth(now) - roundTenth(before));
    change = rounded === 0 ? 0 : rounded;
  }
  return { now, before, change };
}

function classify(row) {
  const change = row?.change;
  if (typeof change === 'number') {
    if (change < 0) return 'improved';
    if (change > 0) return 'worsened';
    return 'unchanged';
  }
  const nowRanked = typeof row?.now === 'number';
  const beforeRanked = typeof row?.before === 'number';
  if (nowRanked && !beforeRanked) return 'improved';
  if (!nowRanked && beforeRanked) return 'worsened';
  return 'unchanged';
}

function summarize(keywords) {
  const summary = { improved: 0, worsened: 0, unchanged: 0, topThree: 0, firstPage: 0 };
  for (const row of keywords) {
    summary[classify(row.organic)] += 1;
    const place = row.organic.now;
    if (typeof place !== 'number') continue;
    if (place <= 10) summary.firstPage += 1;
    if (place <= 3) summary.topThree += 1;
  }
  return summary;
}

function indexSnapshot(snap) {
  const map = new Map();
  const list = Array.isArray(snap?.keywords) ? snap.keywords : [];
  for (const row of list) {
    const keyword = keywordName(row?.keyword);
    if (!keyword || map.has(keyword)) continue;
    map.set(keyword, {
      organic: readPosition(row?.organic),
      maps: readPosition(row?.maps),
      cited: Boolean(row?.aiOverview?.cited),
    });
  }
  return map;
}

function validMonth(month) {
  if (typeof month !== 'string' || !MONTH_RE.test(month)) return false;
  const m = Number(month.slice(5, 7));
  return m >= 1 && m <= 12;
}

function indexMonthly(monthly, currentAt) {
  const map = new Map();
  const stamp = iso(currentAt);
  if (!stamp) return map;
  const month = stamp.slice(0, 7);
  const rows = (Array.isArray(monthly) ? monthly : [])
    .filter((row) => validMonth(row?.month) && row.month <= month)
    .sort((a, b) => compareText(a.month, b.month));
  const picked = rows.at(-1);
  const list = Array.isArray(picked?.keywords) ? picked.keywords : [];
  for (const row of list) {
    const keyword = keywordName(row?.keyword);
    if (!keyword || map.has(keyword)) continue;
    map.set(keyword, { organic: row?.avgOrganic, maps: row?.avgMaps });
  }
  return map;
}

function loadSnapshots(raw, nowMs) {
  const rows = [];
  for (let index = 0; index < raw.length; index += 1) {
    const snap = raw[index];
    const at = timeMs(snap?.ranAt);
    if (!Number.isFinite(at) || at > nowMs) continue;
    rows.push({ snap, at, index });
  }
  rows.sort((a, b) => a.at - b.at || a.index - b.index);
  return rows;
}

function emptyBlock(period, reason) {
  return {
    period,
    keywords: [],
    summary: { improved: 0, worsened: 0, unchanged: 0, topThree: 0, firstPage: 0 },
    empty: true,
    reason,
  };
}

/**
 * @param {{ plan?: string, lastReportAt?: string|number|Date, now?: string|number|Date }} input
 * @returns {{ due: boolean, nextAt: string|null }}
 */
export function reportDue(input) {
  const { plan, lastReportAt, now } = input ?? {};
  // Own keys only. Inherited names such as constructor are not a cadence.
  const days = typeof plan === 'string' && Object.hasOwn(REPORT_EVERY_DAYS, plan) ? REPORT_EVERY_DAYS[plan] : 0;
  const nowMs = timeMs(now);
  if (!days || !Number.isFinite(nowMs)) return { due: false, nextAt: null };
  const lastMs = timeMs(lastReportAt);
  if (!Number.isFinite(lastMs)) return { due: true, nextAt: iso(nowMs) };
  const nextMs = lastMs + days * DAY_MS;
  if (!Number.isFinite(nextMs) || Math.abs(nextMs) > MAX_TIME_MS) return { due: false, nextAt: null };
  return { due: nowMs >= nextMs, nextAt: iso(nextMs) };
}

/**
 * Newest snapshot in the window against the snapshot before it.
 * A keyword missing from that earlier snapshot uses the newest monthly average.
 */
export function buildSeoBlock(input) {
  const { siteDoc, now, windowDays } = input ?? {};
  const nowMs = timeMs(now);
  const span = windowDaysOf(windowDays);
  const period = Number.isFinite(nowMs)
    ? { from: iso(nowMs - span * DAY_MS), to: iso(nowMs) }
    : { from: null, to: null };
  if (!Number.isFinite(nowMs)) return emptyBlock(period, 'Ingen måling er lagret.');

  const ranks = siteDoc && typeof siteDoc === 'object' ? siteDoc.ranks : null;
  const raw = Array.isArray(ranks?.snapshots) ? ranks.snapshots : [];
  const rows = loadSnapshots(raw, nowMs);
  if (!rows.length) return emptyBlock(period, 'Ingen måling er lagret.');

  const fromMs = nowMs - span * DAY_MS;
  const current = rows.at(-1);
  if (current.at < fromMs) return emptyBlock(period, 'Ingen måling i perioden.');

  const previous = rows.length > 1 ? rows.at(-2) : null;
  const currentMap = indexSnapshot(current.snap);
  const previousMap = previous ? indexSnapshot(previous.snap) : null;
  const monthlyMap = indexMonthly(ranks?.monthly, current.at);
  const keywords = [...currentMap.keys()].sort(compareText).map((keyword) => {
    const cur = currentMap.get(keyword);
    const prev = previousMap?.has(keyword) ? previousMap.get(keyword) : monthlyMap.get(keyword);
    return {
      keyword,
      organic: channel(cur.organic, prev?.organic),
      maps: channel(cur.maps, prev?.maps),
      aiOverviewCited: cur.cited,
    };
  });
  return { period, keywords, summary: summarize(keywords), empty: false, reason: '' };
}

function placeText(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return String(roundTenth(value));
  return 'ikke rangert';
}

function movement(row) {
  const nowText = placeText(row?.now);
  const beforeText = placeText(row?.before);
  const change = typeof row?.change === 'number' && Number.isFinite(row.change) ? row.change : null;
  let how = 'uendret';
  if (change !== null) {
    if (change < 0) how = 'bedre';
    else if (change > 0) how = 'svakere';
  } else if (nowText === 'ikke rangert' && beforeText !== 'ikke rangert') how = 'svakere';
  else if (nowText !== 'ikke rangert' && beforeText === 'ikke rangert') how = 'bedre';
  return `${nowText} (før ${beforeText}, ${how})`;
}

function keywordLine(row) {
  const name = oneLine(row?.keyword).slice(0, 80);
  const cited = row?.aiOverviewCited ? ', nevnt i et kort svar' : '';
  return `${name}: søk ${movement(row?.organic)}, kart ${movement(row?.maps)}${cited}`;
}

function summaryLine(summary) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const n = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return `Oppsummering: ${n(s.improved)} bedre, ${n(s.worsened)} svakere, ${n(s.unchanged)} uendret. ${n(s.topThree)} i topp 3. ${n(s.firstPage)} på første side.`;
}

function day(value) {
  const ms = timeMs(value);
  const stamp = Number.isFinite(ms) ? iso(ms) : null;
  if (!stamp) return oneLine(value).slice(0, 40);
  return stamp.slice(0, 10);
}

function cleanName(value) {
  const text = oneLine(value).replace(/\s+/g, ' ').trim();
  return text.slice(0, 120) || 'nettstedet';
}

/** Norwegian bokmål notice. The same block and name always give the same lines. */
export function renderReportText(block, input) {
  const { siteName } = input ?? {};
  const subject = `Måling for ${cleanName(siteName)}`.slice(0, MAX_SUBJECT_CHARS);
  const data = block && typeof block === 'object' ? block : {};
  if (data.empty === true) {
    const reason = oneLine(data.reason) || 'Ingen måling er lagret.';
    return { subject, text: [subject, reason, DISCLAIMER].join('\n') };
  }
  const header = [subject, `Periode: ${day(data.period?.from)} - ${day(data.period?.to)}`, '', DISCLAIMER, ''];
  const rows = (Array.isArray(data.keywords) ? data.keywords : []).map(keywordLine);
  const tail = ['', summaryLine(data.summary)];
  const room = MAX_LINES - header.length - tail.length;
  let shown = rows;
  let extra = 0;
  if (rows.length > room) {
    const keep = Math.max(room - 1, 0);
    extra = rows.length - keep;
    shown = rows.slice(0, keep);
  }
  const lines = [...header, ...shown];
  if (extra > 0) lines.push(`Og ${extra} søkeord til.`);
  lines.push(...tail);
  return { subject, text: lines.join('\n') };
}

function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** The row stored on siteDoc.reports. Does not change `block` or `text`. */
export function reportRecord(input) {
  const { block, text, now } = input ?? {};
  const source = block && typeof block === 'object' ? block : {};
  const period = {
    from: source.period && typeof source.period === 'object' ? (source.period.from ?? null) : null,
    to: source.period && typeof source.period === 'object' ? (source.period.to ?? null) : null,
  };
  const names = Array.isArray(source.keywords)
    ? source.keywords.map((row) => keywordName(row?.keyword))
    : [];
  const id = createHash('sha256').update(`${period.from ?? ''}\n${period.to ?? ''}\n${names.join('\n')}`).digest('hex');
  let subject = '';
  let body = '';
  if (typeof text === 'string') body = text;
  else if (text && typeof text === 'object') {
    subject = typeof text.subject === 'string' ? text.subject : '';
    body = typeof text.text === 'string' ? text.text : '';
  }
  const counts = source.summary && typeof source.summary === 'object' ? source.summary : {};
  const nowMs = timeMs(now);
  return {
    id,
    sentAt: null,
    subject: oneLine(subject).slice(0, MAX_SUBJECT_CHARS),
    text: body.slice(0, MAX_TEXT_CHARS),
    period,
    summary: {
      improved: countOf(counts.improved),
      worsened: countOf(counts.worsened),
      unchanged: countOf(counts.unchanged),
      topThree: countOf(counts.topThree),
      firstPage: countOf(counts.firstPage),
    },
    empty: source.empty === true,
    reason: typeof source.reason === 'string' ? source.reason : '',
    generatedAt: Number.isFinite(nowMs) ? iso(nowMs) : null,
  };
}
