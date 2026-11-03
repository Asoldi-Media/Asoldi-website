import { createHash } from 'node:crypto';
import { listOffers } from '../../data/offers.js';
import { pdfLooksLikeAsoldiContract } from './pdf-text.js';
import { listInboxItems } from './store.js';

export const TINY_PDF_BYTES = 1000;
const VISION_MS = 12000;

/** Bottom-of-page evidence that the client signed. Size, page or image counts alone never are. */
export const SIGNATURE_SIGNALS = ['vision-signed-bottom', 'right-bottom-writing', 'right-bottom-date', 'client-date-filled'];

/** A preview_accept item in the inbox store (capped at 400 items, so offer acceptance is checked too). */
export function hasPreviewAcceptedContract(salesClientId = '') {
  const id = String(salesClientId || '');
  if (!id) return false;
  return listInboxItems({ salesClientId: id, kind: 'signed_contract' }).some((item) => (
    item.signedVerdict === 'preview_accept' || String(item.messageId || '').startsWith(`preview-${id}`)
  ));
}

/** Solgt already, signed on the preview (offer acceptance), or a stored preview_accept item. */
export function contractAlreadySigned(client = {}) {
  if (!client?.id) return false;
  if (client.progression?.contractSigned) return true;
  if (listOffers().some((offer) => offer.salesClientId === client.id && offer.acceptance?.acceptedAt)) return true;
  return hasPreviewAcceptedContract(client.id);
}

/** Venter signering: the offer went out (Tilbud ticked or a contract send stamped). */
export function awaitingSignature(client = {}) {
  return Boolean(client?.progression?.offerSent || String(client?.contractSentAt || '').trim());
}

/** At least one bottom-of-page signal, and vision did not see a blank client line. */
export function hasSignatureSignal(inspection = {}) {
  const reasons = Array.isArray(inspection?.reasons) ? inspection.reasons : [];
  if (reasons.includes('vision-blank-bottom')) return false;
  return reasons.some((reason) => SIGNATURE_SIGNALS.includes(reason));
}

/**
 * The one rule for an inbound contract, used by live intake (file-contract.js) and the backfill.
 * Solgt only for a signed Asoldi contract PDF from the client's own From address while the card is
 * in Venter signering. `matched.via` other than 'email' (org, name, an AI-read 'hint') never accepts.
 * A last page without the client's signature block (an invoice, a CHAPANA receipt, printed terms) goes to a person.
 * @returns {{ status: 'unmatched'|'already_signed'|'unsigned_copy'|'pending'|'accepted', markSold: boolean, reason: string }}
 */
export function decideInboundContract({ client = null, matched = {}, inspection = {} } = {}) {
  const decision = (status, reason, markSold = false) => ({ status, markSold, reason });
  if (!client?.id) return decision('unmatched', 'no-client');
  if (contractAlreadySigned(client)) return decision('already_signed', 'already-signed');
  if (!(Number(inspection?.inboundBytes) || 0)) return decision('pending', 'no-pdf');
  if (inspection?.shaMatch) return decision('unsigned_copy', 'identical-to-sent');
  if (inspection?.clientBlock === false) return decision('pending', 'no-signature-block');
  if (inspection?.verdict === 'unsigned') return decision('unsigned_copy', 'unsigned');
  if (!inspection?.isAsoldiContract) return decision('pending', 'not-asoldi-contract');
  if (matched?.via !== 'email' || matched?.client?.id !== client.id) return decision('pending', 'not-client-address');
  if (!awaitingSignature(client)) return decision('pending', 'not-awaiting-signature');
  if (inspection.verdict === 'likely' && hasSignatureSignal(inspection)) return decision('accepted', 'signed', true);
  return decision('pending', inspection.verdict === 'likely' ? 'no-signature-signal' : 'possible');
}

function latin1(buffer) {
  return Buffer.isBuffer(buffer) ? buffer.toString('latin1') : Buffer.from(buffer || []).toString('latin1');
}

export function countPdfImageXObjects(buffer) {
  return (latin1(buffer).match(/\/Subtype\s*\/Image\b/g) || []).length;
}

export function countPdfEof(buffer) {
  return (latin1(buffer).match(/%%EOF/g) || []).length;
}

export function guessPdfPageCount(buffer) {
  const text = latin1(buffer);
  const counted = text.match(/\/Type\s*\/Pages\b[^>]*\/Count\s+(\d+)/);
  if (counted) return Number(counted[1]) || 0;
  return (text.match(/\/Type\s*\/Page\b/g) || []).length;
}

export function fingerprintPdfBuffer(buffer, fileName = '') {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  return {
    byteLength: bytes.length,
    pageCount: guessPdfPageCount(bytes),
    imageCount: countPdfImageXObjects(bytes),
    eofCount: countPdfEof(bytes),
    sha256: bytes.length ? createHash('sha256').update(bytes).digest('hex') : '',
    fileName: String(fileName || ''),
    source: 'buffer',
  };
}

/** The client's signature block ("For kunden (…)" / "For client") anywhere in the text. */
const CLIENT_BLOCK_TEXT_RE = /(?<!\p{L})for\s+(?:kunden|client)(?!\p{L})/iu;
/** "Dato:" / "Date:" as its own word: "Fakturadato:" or "Forfallsdato:" on an invoice never count. */
const BLANK_DATE_RE = /(?<!\p{L})(?:date|dato):\s*_{4,}/giu;
const FULL_DATE_RE = /(?<!\p{L})(?:date|dato):\s*\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/giu;

/** Both columns dated and no blank date line, on a page that has the client's signature block. */
export function clientDateSignals(text = '') {
  const raw = String(text || '');
  const blanks = (raw.match(BLANK_DATE_RE) || []).length;
  const filled = (raw.match(FULL_DATE_RE) || []).length;
  return {
    blankClientDate: blanks >= 1,
    clientDateFilled: blanks === 0 && filled >= 2 && CLIENT_BLOCK_TEXT_RE.test(raw),
  };
}

const SIGNED_WORD = /(?<!\p{L})(?:signert\p{L}*|underskrev(?:e[tn]|ne)\p{L}*|skrevet under|signed(?!\s+(?:up|out|in)\b))(?!\p{L})/iu;
const NEGATED_SIGNED = /(?<!\p{L})(?:ikke|ikkje|not|never|aldri|uten|\p{L}+n['’]t)(?:\s+\S+){0,3}?\s+(?:signert|underskrev|skrevet under|signed)/iu;

/** The client says it is signed. Questions ('Har dere signert?') and negations ('ikke signert', 'usignert') do not count. */
export function emailLooksSigned(text = '') {
  return String(text || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .some((sentence) => (
      sentence
      && !sentence.endsWith('?')
      && SIGNED_WORD.test(sentence)
      && !NEGATED_SIGNED.test(sentence)
    ));
}

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Score whether an inbound Asoldi PDF is the unsigned original bounced back,
 * or a copy the client actually signed at the bottom.
 *
 * `likely` → notify Admin "Kontrakt mottatt"
 * `possible` → still notify, labelled as needs a look
 * `unsigned` → save on the card, do not alarm
 */
export function scoreContractSigning(input = {}) {
  const inboundBytes = Number(input.inboundBytes) || 0;
  const originalBytes = Number(input.originalBytes) || 0;
  const inboundPages = Number(input.inboundPages) || 0;
  const originalPages = Number(input.originalPages) || 0;
  const eofCount = Number(input.eofCount) || 0;
  const imageCount = Number(input.imageCount) || 0;
  const originalImageCount = Number(input.originalImageCount) || 0;
  const blankClientDate = Boolean(input.blankClientDate);
  const clientDateFilled = Boolean(input.clientDateFilled);
  const emailSaysSigned = Boolean(input.emailSaysSigned);
  const originalSource = String(input.originalSource || '');
  const shaMatch = Boolean(input.shaMatch);
  const vision = input.vision && typeof input.vision === 'object' ? input.vision : null;

  const reasons = [];
  let score = 0;

  if (shaMatch) {
    return { score: -8, verdict: 'unsigned', reasons: ['identical-to-sent'] };
  }
  if (inboundBytes && inboundBytes < TINY_PDF_BYTES) {
    score -= 3;
    reasons.push('tiny-file');
  }
  if (originalBytes > 0 && inboundBytes > 0) {
    const ratio = inboundBytes / originalBytes;
    if (ratio >= 1.2) {
      score += 3;
      reasons.push('much-larger-than-sent');
    } else if (ratio >= 1.08) {
      score += 2;
      reasons.push('larger-than-sent');
    } else if (ratio >= 1.03) {
      score += 1;
      reasons.push('slightly-larger-than-sent');
    } else if (Math.abs(ratio - 1) <= 0.02) {
      score -= originalSource === 'rebuilt' ? 1 : 2;
      reasons.push('same-size-as-sent');
    }
  }
  if (originalPages > 0 && inboundPages > originalPages) {
    score += 3;
    reasons.push('extra-pages');
  }
  if (eofCount >= 2) {
    score += 2;
    reasons.push('incremental-pdf');
  }
  if (originalImageCount > 0 && imageCount > originalImageCount) {
    score += 2;
    reasons.push('extra-images');
  } else if (!originalImageCount && imageCount >= 4) {
    score += 2;
    reasons.push('many-images');
  }
  if (clientDateFilled) {
    score += 2;
    reasons.push('client-date-filled');
  }
  if (blankClientDate) {
    score -= 1;
    reasons.push('client-date-blank');
  }
  if (emailSaysSigned) {
    score += 1;
    reasons.push('email-says-signed');
  }
  if (input.rightBottomExtra) {
    score += 2;
    reasons.push('right-bottom-writing');
  }
  if (input.rightDateFilled && !clientDateFilled) {
    score += 2;
    reasons.push('right-bottom-date');
  }
  if (input.noClientBlock) {
    score -= 2;
    reasons.push('no-client-block');
  }

  const visionConfidence = Number(vision?.confidence);
  const visionSure = Number.isFinite(visionConfidence) ? visionConfidence >= 0.5 : true;
  if (vision && visionSure && vision.clientSigned === true) {
    score += 3;
    reasons.push('vision-signed-bottom');
  } else if (vision && visionSure && vision.clientSigned === false) {
    score -= 2;
    reasons.push('vision-blank-bottom');
  }
  if (vision && visionSure && vision.clientDateFilled === true && !clientDateFilled) {
    score += 1;
    reasons.push('vision-date-filled');
  }

  let verdict = 'unsigned';
  if (score >= 3) verdict = 'likely';
  else if (score >= 1) verdict = 'possible';
  return { score, verdict, reasons };
}

function parseJsonObject(text = '') {
  const raw = String(text || '').replace(/```(?:json)?/gi, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

const CLIENT_BLOCK_LABEL_RE = /^for (?:kunden|client)\b/i;
const SIGNATURE_LINE_RE = /^signatur(?:e)?\b/i;
const FILLED_DATE_RE = /^(?:dato|date):?\s*\d{1,2}[./-]\d{1,2}/iu;
/** How far below the client's "Signatur" line their signature area reaches, in PDF points. */
const SIGNATURE_AREA_PT = 140;
/** A wrapped label line sits at most this far below the line above it, in PDF points. */
const LABEL_LINE_GAP_PT = 16;
const MAX_WRAPPED_LINES = 4;

function isTemplateSignatureLabel(text = '') {
  return /^(for (?:client|kunden)\b.*|signatur(?:e)?\b.*|(?:date|dato):?\s*_{4,}|_{4,}|(?:date|dato):)$/i.test(String(text || '').trim());
}

function textKey(value = '') {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * The lines a long label wraps onto: same x as `start`, straight below it, through the line that ends
 * in ':' (a business name of 100+ characters wraps "For kunden (…):" over three or four lines).
 */
function wrappedLabelRows(rows = [], start = null, { skip = () => false } = {}) {
  const wrapped = new Set();
  if (!start || /:\s*$/.test(start.text)) return wrapped;
  const below = rows
    .filter((row) => row !== start && !skip(row) && Math.abs(row.x - start.x) <= 2 && row.y < start.y)
    .sort((a, b) => b.y - a.y);
  let last = start;
  for (const row of below) {
    if (last.y - row.y > LABEL_LINE_GAP_PT) break;
    wrapped.add(row);
    last = row;
    if (/:\s*$/.test(row.text) || wrapped.size >= MAX_WRAPPED_LINES) break;
  }
  return wrapped;
}

/**
 * Text the client added in their own signature area of the last page. Today's template puts
 * "For kunden (…)" / "Signatur (…):" mid-page, so the area starts at the client's Signatur line,
 * and the lines a long business or signatory name wraps onto stay out. Without the client's label
 * nothing counts (an invoice total, a receipt amount or a page number is not a signature).
 * Text printed at the same spot on the last page of the contract we built (`template` items) never counts.
 * A filled date is reported as rightDateFilled, not as extra writing. `clientBlock` is false for a page
 * with text but no "For kunden"/"For client" anywhere, null for a page without text (a scan).
 * @param {{str: string, x: number, y: number}[]} items PDF coordinates, y grows upwards
 * @param {{template?: {str: string, x: number, y: number}[]}} page
 */
export function signatureAreaCues(items = [], { template = [] } = {}) {
  const toRows = (list) => (Array.isArray(list) ? list : [])
    .map((item) => ({ text: String(item?.str || '').trim(), x: Number(item?.x) || 0, y: Number(item?.y) || 0 }))
    .filter((row) => row.text);
  const rows = toRows(items);
  const printed = toRows(template);
  const pageText = rows.map((row) => row.text).join(' ');
  const clientBlock = rows.length ? CLIENT_BLOCK_TEXT_RE.test(pageText) : null;
  const label = rows.find((row) => CLIENT_BLOCK_LABEL_RE.test(row.text));
  if (!label) return { extraCount: 0, extraText: '', rightDateFilled: false, pageText, clientBlock };
  const isPrinted = (row) => printed.some((cell) => (
    textKey(cell.text) === textKey(row.text) && Math.abs(cell.x - row.x) <= 3 && Math.abs(cell.y - row.y) <= 3
  ));
  const signLine = rows.find((row) => (
    SIGNATURE_LINE_RE.test(row.text) && Math.abs(row.x - label.x) <= 20 && row.y < label.y && row.y >= label.y - 80
  ));
  const labelLines = wrappedLabelRows(rows, label, { skip: (row) => row === signLine });
  const signLines = wrappedLabelRows(rows, signLine, { skip: (row) => labelLines.has(row) });
  const top = signLine ? signLine.y + 2 : label.y + 2;
  const inArea = (row) => row.x >= label.x - 20 && row.y <= top && row.y >= top - SIGNATURE_AREA_PT;
  const extras = [];
  let rightDateFilled = false;
  for (const row of rows) {
    if (!inArea(row) || isPrinted(row) || labelLines.has(row) || signLines.has(row)) continue;
    if (FILLED_DATE_RE.test(row.text)) {
      rightDateFilled = true;
      continue;
    }
    if (isTemplateSignatureLabel(row.text)) continue;
    // The last line of a wrapped "Signatur (…):" label, at the label's x and ending in ':'.
    if (Math.abs(row.x - label.x) <= 2 && /:\s*$/.test(row.text)) continue;
    extras.push(row.text);
  }
  return {
    extraCount: extras.length,
    extraText: extras.join(' ').slice(0, 120),
    rightDateFilled,
    pageText,
    clientBlock,
  };
}

/**
 * pdf-parse bundles pdfjs 5 and leaves its worker on globalThis.pdfjsWorker, so pdfjs-dist 4 refused every
 * document ("API version does not match the Worker version") and the layout cues never ran. Hand v4 its own
 * worker for the synchronous getDocument call (that is when the fake worker picks it), then put pdf-parse's back.
 */
async function openWithOwnPdfjs(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const saved = globalThis.pdfjsWorker;
  const { WorkerMessageHandler } = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  try {
    globalThis.pdfjsWorker = { WorkerMessageHandler };
    return pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      verbosity: 0,
    });
  } finally {
    if (saved === undefined) delete globalThis.pdfjsWorker;
    else globalThis.pdfjsWorker = saved;
  }
}

/** Text items (with positions) and size of a PDF's last page. */
export async function lastPageItems(buffer) {
  const doc = await withTimeout((await openWithOwnPdfjs(buffer)).promise, 8000, 'pdfjs-timeout');
  try {
    const page = await doc.getPage(doc.numPages);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const items = (content.items || []).map((item) => ({
      str: item.str,
      x: Number(item.transform?.[4]) || 0,
      y: Number(item.transform?.[5]) || 0,
    }));
    return { items, width: viewport.width, height: viewport.height };
  } finally {
    await doc.destroy();
  }
}

async function lastPageTextCues(buffer, { template = null } = {}) {
  const page = await lastPageItems(buffer);
  let printed = [];
  if (template?.length) {
    try {
      printed = (await lastPageItems(template)).items;
    } catch {
      printed = [];
    }
  }
  return signatureAreaCues(page.items, { template: printed });
}

async function screenshotLastPage(buffer) {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: buffer });
  try {
    const shot = await parser.getScreenshot({
      last: 1,
      scale: 1.2,
      desiredWidth: 900,
      imageBuffer: true,
      imageDataUrl: true,
    });
    const page = Array.isArray(shot?.pages) ? shot.pages[shot.pages.length - 1] : null;
    if (!page) return null;
    const bytes = page.data ? Buffer.from(page.data) : null;
    const dataUrl = String(page.dataUrl || '');
    if (!bytes?.length && !dataUrl) return null;
    return { bytes, dataUrl, mimeType: 'image/png' };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

async function askVisionIfSigned(screenshot) {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || !screenshot) return null;
  const dataUrl = screenshot.dataUrl || '';
  const base64 = dataUrl.includes(',')
    ? dataUrl.slice(dataUrl.indexOf(',') + 1)
    : (screenshot.bytes ? Buffer.from(screenshot.bytes).toString('base64') : '');
  if (!base64) return null;
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey });
  const response = await withTimeout(ai.models.generateContent({
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    contents: [{
      role: 'user',
      parts: [
        {
          text: `This is the LAST PAGE of an Asoldi service agreement.
LEFT column is "For CHAPANA (Asoldi Marketing)" and may already have a printed signature and date. Ignore the left column.
RIGHT column is "For kunden (…)" / "For Client". Decide if the CLIENT has signed in the right column:
- handwriting, ink, a drawn name, a signature image, a tick in a name, or a filled date under the right signature line
- vs a blank signature line and "Dato: ____________" / "Date: ____________"
Return JSON only: {"clientSigned":true|false,"clientDateFilled":true|false,"confidence":0-1,"notes":""}`,
        },
        { inlineData: { mimeType: screenshot.mimeType || 'image/png', data: base64 } },
      ],
    }],
  }), VISION_MS, 'vision-timeout');
  const text = response?.text
    || response?.candidates?.[0]?.content?.parts?.map((part) => part.text).join('\n')
    || '';
  const parsed = parseJsonObject(text);
  if (!parsed) return null;
  return {
    clientSigned: parsed.clientSigned === true,
    clientDateFilled: parsed.clientDateFilled === true,
    confidence: Number(parsed.confidence),
    notes: String(parsed.notes || '').slice(0, 240),
  };
}

async function enrichPageCount(buffer, fallback) {
  try {
    const { PDFParse } = await import('pdf-parse');
    const parser = new PDFParse({ data: buffer });
    try {
      const info = await parser.getInfo();
      return { pages: Number(info?.total) || fallback, parsed: Boolean(info?.total) };
    } finally {
      await parser.destroy().catch(() => {});
    }
  } catch {
    return { pages: fallback, parsed: false };
  }
}

/** The contract PDF we would send this client today (null without an offer that has a contract). */
async function rebuildOriginalContract(client = {}) {
  if (!client?.id) return null;
  try {
    const { getOfferForClient } = await import('../../data/sales-offers.js');
    const { buildContractPdf, contractInputsForOffer, offerContractIsAvailable } = await import('../offer-contract-pdf.js');
    const { clientWithOfferParty } = await import('../offer-readiness.js');
    const offer = getOfferForClient(client.id);
    if (!offer || !offerContractIsAvailable(offer)) return null;
    const dateRaw = client.contractSentAt || offer.sentAt;
    const date = dateRaw ? new Date(dateRaw) : new Date();
    const view = clientWithOfferParty(client, offer, {});
    const buffer = await buildContractPdf({
      client: view,
      ...contractInputsForOffer(offer, client),
      date: Number.isNaN(date.getTime()) ? new Date() : date,
    });
    return buffer?.length ? buffer : null;
  } catch {
    return null;
  }
}

function storedOriginal(original = {}) {
  const byteLength = Number(original?.byteLength) || 0;
  const sha256 = String(original?.sha256 || '');
  if (!byteLength && !sha256) return null;
  return {
    byteLength,
    pageCount: Number(original.pageCount) || 0,
    imageCount: Number(original.imageCount) || 0,
    eofCount: Number(original.eofCount) || 0,
    sha256,
    fileName: String(original.fileName || ''),
    source: String(original.source || 'sent'),
  };
}

export async function inspectInboundContract({
  buffer,
  fileName = '',
  pdfText = '',
  emailText = '',
  original = null,
  client = null,
  vision = true,
  template = null,
} = {}) {
  const asoldi = pdfLooksLikeAsoldiContract(pdfText, fileName, { buffer });
  const inbound = fingerprintPdfBuffer(buffer || Buffer.alloc(0), fileName);
  const parsed = buffer?.length
    ? await enrichPageCount(buffer, inbound.pageCount)
    : { pages: inbound.pageCount, parsed: false };
  inbound.pageCount = parsed.pages;
  const emailSaysSigned = emailLooksSigned(emailText);
  let baseline = storedOriginal(original);
  // The unsigned contract as we built it: size baseline when nothing was stored, and the layout pass's template.
  let rebuilt = template?.length ? template : null;
  if (!rebuilt && client && (!baseline || asoldi)) rebuilt = await rebuildOriginalContract(client);
  if (!baseline && rebuilt) baseline = { ...fingerprintPdfBuffer(rebuilt), source: 'rebuilt' };

  const shaMatch = Boolean(baseline?.sha256 && inbound.sha256 && baseline.sha256 === inbound.sha256);
  let layoutCues = null;
  if (asoldi && parsed.parsed && buffer?.length >= TINY_PDF_BYTES && !shaMatch) {
    try {
      layoutCues = await lastPageTextCues(buffer, { template: rebuilt });
    } catch {
      layoutCues = null;
    }
  }
  // Extracted text is capped at 12000 chars, so a long contract's signature page only shows in the layout pass.
  const dates = clientDateSignals(layoutCues?.pageText || pdfText);
  // A last page with text but no client signature block is an invoice, a receipt or printed terms: no vision.
  const noClientBlock = layoutCues?.clientBlock === false;
  let visionResult = null;
  if (vision && asoldi && parsed.parsed && buffer?.length >= TINY_PDF_BYTES && !shaMatch && !noClientBlock) {
    try {
      const shot = await withTimeout(screenshotLastPage(buffer), VISION_MS, 'screenshot-timeout');
      visionResult = await askVisionIfSigned(shot);
    } catch {
      visionResult = null;
    }
  }

  const scored = scoreContractSigning({
    inboundBytes: inbound.byteLength,
    originalBytes: baseline?.byteLength || 0,
    inboundPages: inbound.pageCount,
    originalPages: baseline?.pageCount || 0,
    eofCount: inbound.eofCount,
    imageCount: inbound.imageCount,
    originalImageCount: baseline?.imageCount || 0,
    blankClientDate: dates.blankClientDate,
    clientDateFilled: dates.clientDateFilled,
    emailSaysSigned,
    originalSource: baseline?.source || '',
    shaMatch,
    rightBottomExtra: Boolean(layoutCues?.extraCount),
    rightDateFilled: Boolean(layoutCues?.rightDateFilled),
    noClientBlock,
    vision: visionResult,
  });

  const status = scored.verdict === 'unsigned' ? 'unsigned_copy' : 'pending';
  const summaryBits = {
    likely: 'Signert kontrakt (sjekket bunnen).',
    possible: 'Mulig signert kontrakt — sjekk bunnen av PDF.',
    unsigned: 'Usignert kopi av sendt kontrakt.',
  };

  return {
    isAsoldiContract: asoldi,
    verdict: scored.verdict,
    status,
    score: scored.score,
    reasons: scored.reasons,
    summary: summaryBits[scored.verdict] || summaryBits.unsigned,
    inboundBytes: inbound.byteLength,
    originalBytes: baseline?.byteLength || 0,
    inboundPages: inbound.pageCount,
    originalPages: baseline?.pageCount || 0,
    imageCount: inbound.imageCount,
    shaMatch,
    clientBlock: layoutCues?.clientBlock ?? null,
    vision: visionResult,
  };
}
