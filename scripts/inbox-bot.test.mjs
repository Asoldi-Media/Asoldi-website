import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.APP_DATA_DIR = mkdtempSync(join(tmpdir(), 'asoldi-inbox-bot-'));
delete process.env.DEEPSEEK_API_KEY;
delete process.env.GEMINI_API_KEY;

const sales = await import('../data/sales.js');
const clientPortal = await import('../data/client-portal.js');
const { categorizeEmailHeuristic, normalizeMediaBucket } = await import('../lib/inbox-bot/categorize.js');
const { matchSalesClient, parseEmailAddress } = await import('../lib/inbox-bot/match-client.js');
const { pdfLooksLikeAsoldiContract } = await import('../lib/inbox-bot/pdf-text.js');
const { fingerprintPdfBuffer, scoreContractSigning, inspectInboundContract, clientDateSignals, decideInboundContract } = await import('../lib/inbox-bot/inspect-contract.js');
const { backfillRecognizedSignedContracts } = await import('../lib/sales-signed-contract.js');
const offers = await import('../data/offers.js');
const { resolveMailboxSource } = await import('../lib/inbox-bot/mail.js');
const {
  backfillInboxReplies,
  inboxAlreadyAnswered,
  ingestInboxMessage,
  markOlderSameSenderDuplicates,
  markOlderSchedulingDuplicates,
  peekInboxMailbox,
  presentInboxBotStatus,
  presentInboxForClient,
  stripSecrets,
} = await import('../lib/inbox-bot/index.js');
const { buildContractPdf } = await import('../lib/offer-contract-pdf.js');
const { appendMediaToBank } = await import('../lib/client-media-store.js');
const { persistMediaFiles } = await import('../lib/ai-assistant/service.js');
const { normalizeNote } = await import('../lib/ai-assistant/gather.js');
const { extractAttachmentNames, collectGmailAttachmentParts, presentGmailMessage } = await import('../lib/gmail-readonly.js');
const { FETCH_TIMEOUT_MS, LOGIN_TIMEOUT_MS, imapCredsPresent, indexOfImapNeedle, parseRfc822 } = await import('../lib/inbox-bot/mail-imap.js');
const inboxStore = await import('../lib/inbox-bot/store.js');
const { faqReply, needsHumanSummary } = await import('../lib/inbox-bot/write.js');
const { mergeWriteDecision } = await import('../lib/inbox-bot/decide.js');

const PORTAL_USER = 'portal-inbox-1';

function seedClient(overrides = {}) {
  return sales.createSalesClient({
    id: overrides.id || 'sale-inbox-1',
    businessName: overrides.businessName || 'Cafe Nordlys',
    contactEmail: overrides.contactEmail || 'eier@nordlys.no',
    clientEmail: overrides.clientEmail || 'nordlys@asoldi-kunde.no',
    orgNumber: overrides.orgNumber || '123456789',
    portalUserId: overrides.portalUserId,
    product: 'asoldi',
  });
}

test('heuristic: Asoldi contract filename is signed_contract', () => {
  const out = categorizeEmailHeuristic({
    subject: 'Avtale',
    text: 'Her er kontrakten',
    attachmentNames: ['Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf'],
  });
  assert.equal(out.kind, 'signed_contract');
});

test('heuristic: logo image plus body is client_elements in logos', () => {
  const out = categorizeEmailHeuristic({
    subject: 'Logo',
    text: 'Her er logoen vår',
    attachmentNames: ['logo-dark.png'],
  });
  assert.equal(out.kind, 'client_elements');
  assert.equal(out.elements[0].bucket, 'logos');
  assert.equal(out.elements[0].isLogo, true);
});

test('heuristic: newsletter without files is other', () => {
  const out = categorizeEmailHeuristic({
    subject: 'Nyhetsbrev uke 12',
    text: 'Les mer på bloggen',
    attachmentNames: [],
  });
  assert.equal(out.kind, 'other');
});

test('pdf text with Asoldi org number looks like a contract', () => {
  assert.equal(pdfLooksLikeAsoldiContract('CHAPANA (Asoldi Marketing) org 934 327 497', 'scan.pdf'), true);
  assert.equal(pdfLooksLikeAsoldiContract('Tjenesteavtale for nettside', 'scan.pdf'), false);
  assert.equal(pdfLooksLikeAsoldiContract('random menu', 'meny.pdf'), false);
  assert.equal(clientDateSignals('Date: ____________').blankClientDate, true);
  assert.equal(clientDateSignals('Dato: ____________').blankClientDate, true);
});

test('match prefers from-email then org nr', () => {
  const clients = [
    seedClient({ id: 'a', contactEmail: 'a@x.no', orgNumber: '111111111', businessName: 'Alpha' }),
    seedClient({ id: 'b', contactEmail: 'b@x.no', orgNumber: '123456789', businessName: 'Cafe Nordlys' }),
  ];
  assert.equal(matchSalesClient(clients, { from: 'Eier <b@x.no>', match: {} }).client.id, 'b');
  assert.equal(matchSalesClient(clients, { from: 'bokholder@regnskap.no', match: { orgNumber: '123 456 789' } }).client.id, 'b');
  assert.equal(parseEmailAddress('Navn <Hei@X.NO>'), 'hei@x.no');
});

test('tiny bounced PDF is stored as unsigned copy and does not set contractSigned', async () => {
  const client = seedClient({ id: 'sale-contract-1', portalUserId: PORTAL_USER });
  clientPortal.upsertClientProfile(PORTAL_USER, { businessName: 'Cafe Nordlys' });
  const pdf = Buffer.from('%PDF-1.4 fake');
  const result = await ingestInboxMessage({
    id: 'gmail-1',
    mailbox: 'damian@asoldi.com',
    from: 'eier@nordlys.no',
    subject: 'Signert avtale',
    text: 'Vedlagt',
    mailAt: '2026-10-10T12:00:00.000Z',
    attachmentNames: ['Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf'],
    attachments: [{ filename: 'Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf', mimeType: 'application/pdf', buffer: pdf }],
  });
  assert.equal(result.kind, 'signed_contract');
  assert.equal(result.inspection.verdict, 'unsigned');
  assert.equal(result.salesClientId, client.id);
  const stored = sales.getSalesClientById(client.id);
  assert.equal(Boolean(stored.progression?.contractSigned), false);
  const inbox = presentInboxForClient(client.id);
  assert.equal(inbox.pendingContracts, 0);
  assert.equal(inbox.contracts[0].status, 'unsigned_copy');
  assert.ok(inbox.contracts[0].fileName);
  const full = join(process.env.APP_DATA_DIR, 'inbox-contracts', client.id, inbox.contracts[0].fileName);
  assert.equal(existsSync(full), true);
  assert.equal(readFileSync(full).equals(pdf), true);
});

test('scan-sized contract without a bottom-of-page signal waits for a human, even in Venter signering', async () => {
  const client = seedClient({
    id: 'sale-contract-scan',
    contactEmail: 'scan@nordlys.no',
  });
  sales.updateSalesClient(client.id, {
    progression: { meetingHeld: true, offerSent: true },
    sentContractFingerprint: {
      byteLength: 78000,
      pageCount: 2,
      imageCount: 1,
      sha256: 'abc',
      source: 'sent',
    },
  });
  const header = '%PDF-1.4\n1 0 obj\n<< /Type /Pages /Count 4 >>\nendobj\n/Subtype /Image\n/Subtype /Image\n/Subtype /Image\n%%EOF\n';
  const pdf = Buffer.concat([Buffer.from(header), Buffer.alloc(400000, 1)]);
  const result = await ingestInboxMessage({
    id: 'imap-scan-1',
    mailbox: 'damian@asoldi.com',
    from: 'scan@nordlys.no',
    subject: 'Signert kontrakt',
    text: 'Vedlagt den signerte avtalen',
    mailAt: '2026-10-10T12:00:00.000Z',
    attachmentNames: ['Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf'],
    attachments: [{ filename: 'Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf', mimeType: 'application/pdf', buffer: pdf }],
  });
  // Size, pages and images alone reach "likely", but nothing shows the client signed the bottom.
  assert.equal(result.inspection.verdict, 'likely');
  assert.equal(result.markedSold, false);
  assert.equal(result.status, 'pending');
  const inbox = presentInboxForClient(client.id);
  assert.equal(inbox.pendingContracts, 1);
  assert.equal(inbox.contracts[0].status, 'pending');
  assert.equal(inbox.signed, null);
  assert.equal(Boolean(sales.getSalesClientById(client.id).progression?.contractSigned), false);
});

test('an identical copy of the sent contract from the client email is an unsigned copy, never Solgt', async () => {
  const client = seedClient({
    id: 'sale-contract-download',
    contactEmail: 'last@nordlys.no',
  });
  const buffer = await buildContractPdf({
    client: {
      businessName: 'Cafe Nordlys',
      orgNumber: '123456789',
      contactPerson: 'Ola Nord',
      contactEmail: 'last@nordlys.no',
      businessAddress: 'Gate 1',
    },
    tierId: 'tier-1-standard',
    date: new Date('2026-10-01'),
  });
  sales.updateSalesClient(client.id, {
    progression: { meetingHeld: true, offerSent: true },
    sentContractFingerprint: fingerprintPdfBuffer(buffer, 'Asoldi-kontrakt.pdf'),
  });
  const result = await ingestInboxMessage({
    id: 'imap-download-1',
    mailbox: 'alexander@asoldi.com',
    from: 'last@nordlys.no',
    subject: 'Avtale',
    text: 'Her er pdf-en',
    mailAt: '2026-10-10T12:00:00.000Z',
    attachmentNames: ['Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf'],
    attachments: [{ filename: 'Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf', mimeType: 'application/pdf', buffer }],
  });
  assert.equal(result.inspection.verdict, 'unsigned');
  assert.equal(result.inspection.shaMatch, true);
  assert.equal(result.item.status, 'unsigned_copy');
  assert.equal(result.markedSold, false);
  assert.equal(Boolean(sales.getSalesClientById(client.id).progression?.contractSigned), false);
  assert.equal(presentInboxForClient(client.id).signed, null);
  assert.equal(presentInboxForClient(client.id).pendingContracts, 0);
});

test('only the client own From address can mark Solgt: org, name and AI-read hint addresses never do', () => {
  const client = { id: 'sale-decide-via', progression: { meetingHeld: true, offerSent: true } };
  const inspection = { isAsoldiContract: true, inboundBytes: 80000, verdict: 'likely', reasons: ['right-bottom-writing'] };
  for (const via of ['org', 'name', 'hint']) {
    const out = decideInboundContract({ client, matched: { via, client }, inspection });
    assert.equal(out.markSold, false, via);
    assert.equal(out.status, 'pending', via);
    assert.equal(out.reason, 'not-client-address', via);
  }
  const fromClient = decideInboundContract({ client, matched: { via: 'email', client }, inspection });
  assert.deepEqual(fromClient, { status: 'accepted', markSold: true, reason: 'signed' });
});

test('preview acceptance backfill marks Solgt (fastTrack: the client e-signed), also on a card without Møte/Tilbud', async () => {
  const client = seedClient({
    id: 'sale-preview-bf',
    contactEmail: 'preview@nordlys.no',
  });
  sales.updateSalesClient(client.id, { progression: { meetingHeld: true, offerSent: true } });
  const offer = offers.upsertPortalOffer({
    salesClientId: client.id,
    salesOfferId: 'offer-preview-bf',
    targetEmail: 'preview@nordlys.no',
    contractHtml: '<article>Avtale</article>',
  });
  offers.recordOfferAcceptance(offer.id, { email: 'preview@nordlys.no' });
  const early = seedClient({ id: 'sale-preview-bf-early', contactEmail: 'early@nordlys.test' });
  const earlyOffer = offers.upsertPortalOffer({
    salesClientId: early.id,
    salesOfferId: 'offer-preview-bf-early',
    targetEmail: 'early@nordlys.test',
    contractHtml: '<article>Avtale</article>',
  });
  offers.recordOfferAcceptance(earlyOffer.id, { email: 'early@nordlys.test' });

  const dry = await backfillRecognizedSignedContracts({ apply: false });
  assert.ok(dry.results.some((row) => row.id === client.id && row.needsSold));
  const earlyRow = dry.results.find((row) => row.id === early.id);
  assert.equal(earlyRow.needsSold, true);
  assert.equal(earlyRow.blocked, undefined);
  assert.equal(Boolean(sales.getSalesClientById(client.id).progression?.contractSigned), false);
  await backfillRecognizedSignedContracts({ apply: true });
  assert.equal(Boolean(sales.getSalesClientById(client.id).progression?.contractSigned), true);
  // An accepted offer is the client's own e-signature, so Møte and Tilbud are ticked with Solgt.
  const earlyAfter = sales.getSalesClientById(early.id).progression || {};
  assert.equal(Boolean(earlyAfter.contractSigned), true);
  assert.equal(Boolean(earlyAfter.meetingHeld), true);
  assert.equal(Boolean(earlyAfter.offerSent), true);
});

test('an Asoldi invoice with Fakturadato/Forfallsdato and a bottom-right total is not a signed contract', async () => {
  const client = seedClient({ id: 'sale-contract-invoice', contactEmail: 'faktura@nordlys.test' });
  sales.updateSalesClient(client.id, { progression: { meetingHeld: true, offerSent: true } });
  assert.equal(clientDateSignals('Fakturadato: 30.10.2026 Forfallsdato: 13.11.2026').clientDateFilled, false);
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({ size: 'A4' });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const ended = new Promise((resolve) => doc.on('end', resolve));
  doc.fontSize(16).text('Faktura', 56, 60);
  doc.fontSize(10).text('CHAPANA', 56, 100).text('Org.nr: 934 327 497 MVA', 56, 114);
  doc.text('Fakturadato: 30.10.2026', 330, 114).text('Forfallsdato: 13.11.2026', 330, 128);
  doc.text('Totalt å betale: 5 000,00', 360, 640).text('Kontonummer: 1234.56.78901', 360, 656);
  doc.end();
  await ended;
  const pdf = Buffer.concat(chunks);
  const result = await ingestInboxMessage({
    id: 'imap-invoice-1',
    mailbox: 'alexander@asoldi.com',
    from: 'faktura@nordlys.test',
    subject: 'Betaling',
    text: 'Hei, fakturaen er betalt.',
    mailAt: '2026-10-10T12:00:00.000Z',
    attachmentNames: ['Faktura-10023.pdf'],
    attachments: [{ filename: 'Faktura-10023.pdf', mimeType: 'application/pdf', buffer: pdf }],
  });
  assert.equal(result.kind, 'signed_contract');
  assert.equal(result.markedSold, false);
  assert.equal(result.status, 'unsigned_copy');
  assert.equal(result.reason, 'unsigned_copy');
  assert.equal(result.inspection.reasons.includes('client-date-filled'), false);
  assert.equal(result.inspection.reasons.includes('right-bottom-writing'), false);
  assert.equal(Boolean(sales.getSalesClientById(client.id).progression?.contractSigned), false);
});

test('identical sent PDF is unsigned even if the email says signed', async () => {
  const buffer = await buildContractPdf({
    client: {
      businessName: 'Cafe Nordlys',
      orgNumber: '123456789',
      contactPerson: 'Ola Nord',
      contactEmail: 'eier@nordlys.no',
      businessAddress: 'Gate 1',
    },
    tierId: 'tier-1-standard',
    date: new Date('2026-10-01'),
  });
  const original = fingerprintPdfBuffer(buffer, 'Asoldi-kontrakt.pdf');
  const inspected = await inspectInboundContract({
    buffer,
    fileName: 'Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf',
    pdfText: 'CHAPANA (Asoldi Marketing) 934327497 Date: ____________',
    emailText: 'Her er den signerte kontrakten',
    original,
    vision: false,
  });
  assert.equal(inspected.verdict, 'unsigned');
  assert.equal(inspected.shaMatch, true);
});

test('generated unsigned contract has a blank client line at the bottom', async () => {
  const buffer = await buildContractPdf({
    client: {
      businessName: 'Cafe Nordlys',
      orgNumber: '123456789',
      contactPerson: 'Ola Nord',
      contactEmail: 'eier@nordlys.no',
      businessAddress: 'Gate 1',
    },
    tierId: 'tier-1-standard',
    date: new Date('2026-10-01'),
  });
  const inspected = await inspectInboundContract({
    buffer,
    fileName: 'Asoldi-kontrakt-Tier-1-Cafe-Nordlys.pdf',
    pdfText: 'CHAPANA (Asoldi Marketing) 934327497 Date: ____________',
    vision: false,
  });
  assert.equal(inspected.verdict, 'unsigned');
  assert.equal(inspected.reasons.includes('right-bottom-writing'), false);
});

test('scan-sized PDF with extra pages and images scores likely signed', () => {
  const out = scoreContractSigning({
    inboundBytes: 920000,
    originalBytes: 78000,
    inboundPages: 4,
    originalPages: 2,
    eofCount: 1,
    imageCount: 4,
    originalImageCount: 1,
    blankClientDate: false,
    clientDateFilled: true,
    emailSaysSigned: true,
    vision: { clientSigned: true, confidence: 0.9 },
  });
  assert.equal(out.verdict, 'likely');
  assert.ok(out.score >= 3);
});

test('Hostinger IMAP is used before Gmail when IMAP passwords exist', async () => {
  process.env.INBOX_IMAP_ALEXANDER_PASS = 'test-pass';
  let probedGmail = false;
  try {
    const source = await resolveMailboxSource('alexander@asoldi.com', {
      listImap: async () => ({ skipped: false, messages: [{ id: '1' }] }),
      probeGmail: async () => {
        probedGmail = true;
        return { skipped: false, empty: false };
      },
      listGmail: async () => ({ skipped: true, messages: [] }),
    });
    assert.equal(source, 'imap');
    assert.equal(probedGmail, false);
  } finally {
    delete process.env.INBOX_IMAP_ALEXANDER_PASS;
  }
});

test('elements ingest files a logo into Kundedata when portal is connected', async () => {
  const userId = 'portal-inbox-logo';
  clientPortal.upsertClientProfile(userId, { businessName: 'Cafe Nordlys' });
  const client = seedClient({
    id: 'sale-logo-1',
    portalUserId: userId,
    contactEmail: 'logo@nordlys.no',
  });
  await ingestInboxMessage({
    id: 'gmail-logo-1',
    mailbox: 'damian@asoldi.com',
    from: 'logo@nordlys.no',
    subject: 'Logo',
    text: 'Her er logoen',
    mailAt: '2026-10-10T12:00:00.000Z',
    attachmentNames: ['merke.png'],
    attachments: [{
      filename: 'merke.png',
      mimeType: 'image/png',
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    }],
  });
  const bank = clientPortal.getClientProfileByUserId(userId)?.clientDataBank || {};
  assert.ok((bank.media?.logos || []).length >= 1);
  assert.ok(String(bank.brandIdentity?.logos?.normal || '').includes('/client-media/'));
  assert.equal(Boolean(sales.getSalesClientById(client.id).progression?.contractSigned), false);
  const presented = presentInboxForClient(client.id);
  assert.equal(presented.elements.length, 1);
  assert.equal(presented.elements[0].status, 'filed');
  assert.ok(presented.elements[0].buckets.includes('logos'));
});

test('persistMediaFiles honors an explicit bucket map', async () => {
  const userId = 'portal-inbox-hero';
  clientPortal.upsertClientProfile(userId, { businessName: 'Hero Test' });
  const saved = await persistMediaFiles(userId, [{
    originalName: 'hero.jpg',
    buffer: Buffer.from([0xff, 0xd8, 0xff, 0xdb]),
  }], { buckets: { 'hero.jpg': { bucket: 'mainHeroImages', isLogo: false } } });
  assert.equal(saved.urls.length, 1);
  const bank = clientPortal.getClientProfileByUserId(userId)?.clientDataBank || {};
  assert.ok((bank.media?.mainHeroImages || []).includes(saved.urls[0]));
  assert.equal((bank.media?.uncategorized || []).includes(saved.urls[0]), false);
});

test('appendMediaToBank writes logo slot once', () => {
  const first = appendMediaToBank({}, { url: '/a.png', bucket: 'logos', isLogo: true });
  const second = appendMediaToBank(first, { url: '/b.png', bucket: 'logos', isLogo: true });
  assert.equal(second.brandIdentity.logos.normal, '/a.png');
  assert.deepEqual(second.media.logos, ['/a.png', '/b.png']);
});

test('gather note keeps mediaFiles buckets', () => {
  const note = normalizeNote({
    mediaFiles: [{ fileName: 'hero.jpg', bucket: 'mainHeroImages' }, { fileName: 'x.bin', bucket: 'nope' }],
  });
  assert.equal(note.mediaFiles[0].bucket, 'mainHeroImages');
  assert.equal(note.mediaFiles[1].bucket, 'uncategorized');
  assert.equal(normalizeMediaBucket('teamImages'), 'teamImages');
});

test('gmail presenter still lists filename-only parts for T01', () => {
  const payload = {
    headers: [{ name: 'Subject', value: 'Hei' }, { name: 'From', value: 'a@b.no' }],
    parts: [{ filename: 'meny.pdf', mimeType: 'application/pdf', body: {} }],
  };
  assert.deepEqual(extractAttachmentNames(payload), ['meny.pdf']);
  assert.equal(collectGmailAttachmentParts(payload).length, 0);
  const presented = presentGmailMessage({ id: 'm1', payload, snippet: 'hei' });
  assert.deepEqual(presented.attachmentNames, ['meny.pdf']);
});

test('RFC822 parser reads a text part and a base64 attachment', () => {
  const raw = [
    'From: Eier <eier@nordlys.no>',
    'To: damian@asoldi.com',
    'Subject: Logo',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain',
    '',
    'Her er logoen',
    '--b1',
    'Content-Type: image/png; name="logo.png"',
    'Content-Disposition: attachment; filename="logo.png"',
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgo=',
    '--b1--',
    '',
  ].join('\r\n');
  const parsed = parseRfc822(raw);
  assert.equal(parseEmailAddress(parsed.from), 'eier@nordlys.no');
  assert.match(parsed.text, /logoen/i);
  assert.equal(parsed.attachments[0].filename, 'logo.png');
  assert.ok(parsed.attachments[0].buffer.length > 0);
});

test('RFC822 parser decodes encoded subjects, names, and UTF-8 quoted-printable bodies', () => {
  const raw = [
    'From: =?UTF-8?Q?Bjarte_=C3=98grey?= <bjarte@example.no>',
    'Subject: =?utf-8?Q?Re:_P=C3=A5minnelse:_Online_m=C3=B8te?= =?utf-8?Q?_om_24_timer?=',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Det passer fint, vi sees p=C3=A5 m=C3=B8tet.',
    '',
  ].join('\r\n');
  const parsed = parseRfc822(raw);
  assert.equal(parsed.subject, 'Re: Påminnelse: Online møte om 24 timer');
  assert.equal(parsed.from, 'Bjarte Øgrey <bjarte@example.no>');
  assert.equal(parsed.text, 'Det passer fint, vi sees på møtet.');
});

test('replies are read without the quoted thread: cancels never book, a moved time books the new time', async () => {
  const { classifyInboxWrite, freshReplyText } = await import('../lib/inbox-bot/write.js');
  const client = { progression: {} };
  const bookedToday = { progression: {}, agreedTime: true, meetingAt: '2026-10-14T15:00:00.000Z' };
  const cancelToday = 'Blir mailene mine mottatt? Jeg kan ikke idag likevel Kari Founder Tel.+47 92 80 78 81 ons. 14. okt. 2026 kl. 15:47 skrev Kari <kari@example.no>: > Hei igjen';
  assert.equal(freshReplyText(cancelToday).includes('15:47'), false);
  const today = classifyInboxWrite(freshReplyText(cancelToday), bookedToday, { now: new Date('2026-10-14T14:00:00Z') });
  assert.equal(today.request, 'cancel');
  assert.equal(today.cancel, true);

  const bookedTomorrow = { progression: {}, agreedTime: true, meetingAt: '2026-10-16T09:00:00.000Z' };
  const cancelTomorrow = 'Hei! Jeg har svart deg flere ganger at jeg må avlyse møtet i morgen. Mvh Marie 15. okt. 2026 kl. 12:00 skrev Alexander fra Asoldi <alexander@asoldi.com>: Påminnelse: Online møte';
  const cancelled = classifyInboxWrite(freshReplyText(cancelTomorrow), bookedTomorrow, { now: new Date('2026-10-15T12:30:00Z') });
  assert.equal(cancelled.intent, 'sales_cancel');
  assert.equal(cancelled.cancel, true);
  assert.equal(cancelled.day, null);
  // No booked meeting: nothing to void, but the client still gets asked for a new time.
  const unbooked = classifyInboxWrite(freshReplyText(cancelTomorrow), client, { now: new Date('2026-10-15T12:30:00Z') });
  assert.equal(unbooked.intent, 'sales_cancel');
  assert.equal(unbooked.cancel, false);

  const moved = 'Hei, Kan vi flytte møtet til onsdag neste uke istedet? Gjerne kl. 15. Med vennlig hilsen Ali ________________________________ Fra: Alexander (Google Kalender) <calendar-notification@google.com> Sendt: fredag 16. oktober 2026 13:59';
  const booked = classifyInboxWrite(freshReplyText(moved), client, { now: new Date('2026-10-16T12:00:00Z') });
  assert.equal(booked.intent, 'sales_book');
  assert.equal(booked.dueAt, '2026-10-21T13:00:00.000Z');

  const drop = classifyInboxWrite('Avlys det hele, vi er ikke interessert', client);
  assert.equal(drop.intent, 'walk_away');
});

test('HTML mail drops style blocks and decodes entities', async () => {
  const { htmlToText } = await import('../lib/inbox-bot/mail-imap.js');
  const text = htmlToText('<head><style>.x{color:red}</style></head><p>Hei&nbsp;der &lt;a@b.no&gt;</p>').replace(/\s+/g, ' ').trim();
  assert.equal(text, 'Hei der <a@b.no>');
});

test('missing IMAP pass is not configured', () => {
  assert.equal(imapCredsPresent('alexander@asoldi.com', {}), false);
});

test('only Alexander is read for now, even if a Damian pass exists', () => {
  assert.equal(imapCredsPresent('damian@asoldi.com', { INBOX_IMAP_DAMIAN_PASS: 'x' }), false);
  assert.equal(imapCredsPresent('alexander@asoldi.com', { INBOX_IMAP_ALEXANDER_PASS: 'x' }), true);
});

test('a one-line tagged LOGIN reply is found at the start of the buffer', () => {
  const find = (text) => indexOfImapNeedle(Buffer.from(text), Buffer.from('ASX1 '), true);
  assert.equal(find('ASX1 OK [CAPABILITY IMAP4rev1] Logged in\r\n'), 0);
  assert.equal(find('* FLAGS (\\Seen)\r\nASX1 OK done\r\n'), 17);
  assert.equal(find('body mentions XASX1 here\r\n'), -1);
});

test('LOGIN timeout stays short and FETCH is longer', () => {
  assert.equal(LOGIN_TIMEOUT_MS, 8000);
  assert.ok(FETCH_TIMEOUT_MS > LOGIN_TIMEOUT_MS);
});

test('status reports configured without showing the password', async () => {
  process.env.INBOX_IMAP_ALEXANDER_PASS = 'super-secret-pass';
  try {
    const payload = await presentInboxBotStatus({
      probeLogin: async (mailbox) => ({ mailbox, configured: true, ok: true, reason: '', source: 'imap' }),
    });
    const raw = JSON.stringify(payload);
    assert.equal(raw.includes('super-secret-pass'), false);
    assert.equal(payload.mailboxes.length, 1);
    assert.equal(payload.mailboxes[0].mailbox, 'alexander@asoldi.com');
    assert.equal(payload.mailboxes[0].ok, true);
    assert.equal(Object.hasOwn(payload.mailboxes[0], 'pass'), false);
    assert.deepEqual(
      stripSecrets({ INBOX_IMAP_DAMIAN_PASS: 'super-secret-pass', mailbox: 'damian@asoldi.com' }),
      { mailbox: 'damian@asoldi.com' }
    );
  } finally {
    delete process.env.INBOX_IMAP_ALEXANDER_PASS;
  }
});

test('peek classifies Alexander mail without marking processed or sending', async () => {
  const client = seedClient({
    id: 'sale-peek-1',
    contactEmail: 'eier@nordlys.no',
    portalUserId: PORTAL_USER,
  });
  clientPortal.upsertClientProfile(PORTAL_USER, { businessName: 'Cafe Nordlys' });
  let sendCalled = false;
  const peeked = await peekInboxMailbox('alexander@asoldi.com', {
    clients: [client],
    categorize: categorizeEmailHeuristic,
    listImap: async () => ({
      skipped: false,
      messages: [{
        id: 'imap-peek-1',
        mailbox: 'alexander@asoldi.com',
        from: 'Eier <eier@nordlys.no>',
        subject: 'Logo',
        text: 'Her er logoen',
        mailAt: '2026-10-16T10:00:00.000Z',
        attachmentNames: ['logo-dark.png'],
        attachments: [{ filename: 'logo-dark.png', mimeType: 'image/png', buffer: Buffer.from('x') }],
      }],
    }),
  });
  assert.equal(peeked.skipped, false);
  assert.equal(peeked.messages[0].kind, 'client_elements');
  assert.equal(peeked.messages[0].destination, 'kundedata:logos; auto-reply:gather');
  assert.equal(peeked.messages[0].salesClientId, client.id);
  assert.equal(inboxStore.isProcessed('alexander@asoldi.com', 'imap-peek-1'), false);
  assert.equal(sendCalled, false);
  assert.equal(JSON.stringify(peeked).includes('"buffer"'), false);
});

test('peek proposes a sales auto-reply for a clock time without filing', async () => {
  const client = seedClient({
    id: 'sale-peek-time',
    contactEmail: 'tid@nordlys.no',
  });
  const peeked = await peekInboxMailbox('alexander@asoldi.com', {
    clients: [client],
    categorize: categorizeEmailHeuristic,
    now: new Date('2026-10-13T08:00:00.000Z'),
    listImap: async () => ({
      skipped: false,
      messages: [{
        id: 'imap-peek-time',
        mailbox: 'alexander@asoldi.com',
        from: 'tid@nordlys.no',
        subject: 'Møte',
        text: 'Kan vi ta møtet tirsdag kl 14?',
        mailAt: '2026-10-13T10:00:00.000Z',
        attachmentNames: [],
        attachments: [],
      }],
    }),
  });
  assert.equal(peeked.messages[0].kind, 'workshop_time');
  assert.equal(peeked.messages[0].intent, 'sales_book');
  assert.equal(peeked.messages[0].destination, 'auto-reply:sales_book');
  assert.equal(inboxStore.isProcessed('alexander@asoldi.com', 'imap-peek-time'), false);
});

test('cancel proposes new times, adds Ny møtetid, and only the newest mail from that sender gets a reply', async () => {
  const client = seedClient({ id: 'sale-cancel-1', contactEmail: 'marie@example.com' });
  sales.updateSalesClient(client.id, { meetingAt: '2026-10-16T09:00:00.000Z', agreedTime: true });
  const now = new Date('2026-10-15T12:30:00.000Z');
  const sent = [];
  const older = {
    id: 'imap-cancel-old',
    mailbox: 'alexander@asoldi.com',
    from: 'marie@example.com',
    subject: 'Re: Påminnelse',
    text: 'Jeg må avlyse møtet i morgen.',
    mailAt: '2026-10-15T10:00:00.000Z',
  };
  const newer = {
    ...older,
    id: 'imap-cancel-new',
    text: 'Jeg har svart deg flere ganger at jeg må avlyse møtet i morgen. Mvh Marie',
    mailAt: '2026-10-15T12:00:00.000Z',
  };
  const queued = markOlderSchedulingDuplicates([older, newer], { now });
  assert.equal(queued.find((row) => row.id === 'imap-cancel-old').skipWrite, true);
  assert.equal(Boolean(queued.find((row) => row.id === 'imap-cancel-new').skipWrite), false);

  const first = await ingestInboxMessage(queued.find((row) => row.id === 'imap-cancel-new'), {
    now,
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
  });
  const skip = await ingestInboxMessage(queued.find((row) => row.id === 'imap-cancel-old'), {
    now,
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
  });
  assert.equal(first.kind, 'sales_cancel');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /helt i orden/i);
  assert.match(sent[0].text, /Hvilken dag og tid passer bedre/);
  assert.equal(sales.getSalesClientById(client.id).agreedTime, false);
  assert.equal(/30 minutt/i.test(sent[0].text), false);
  assert.equal(skip.reason, 'older-same-thread');
  const live = sales.getSalesClientById(client.id);
  assert.ok((live.nextActions || []).some((row) => /ny møtetid|finn møtetid/i.test(row.name || '') && !row.doneAt));
});

test('a reminder that only repeats the card meeting is skipped; an older real time goes to a person in backfill', async () => {
  const { classifyInboxWrite } = await import('../lib/inbox-bot/write.js');
  const client = seedClient({ id: 'sale-echo-1', contactEmail: 'ali-echo@example.com' });
  sales.updateSalesClient(client.id, { meetingAt: '2026-10-19T13:00:00.000Z', agreedTime: true });
  const liveClient = () => sales.getSalesClientById(client.id);
  const now = new Date('2026-10-18T20:00:00.000Z');
  const reminder = {
    id: 'imap-echo-new',
    mailbox: 'alexander@asoldi.com',
    from: 'ali-echo@example.com',
    subject: 'Re: Påminnelse: Online møte med Asoldi om 24 timer',
    text: 'When: mandag 19. oktober 2026 15:00 – 16:00\nJoin with Google Meet',
    mailAt: '2026-10-18T20:44:00.000Z',
  };
  const flytt = {
    ...reminder,
    id: 'imap-echo-old',
    subject: 'Sv: Invitasjon',
    text: 'Hei, Kan vi flytte møtet til onsdag neste uke istedet? Gjerne kl. 15. Med vennlig hilsen Ali',
    mailAt: '2026-10-17T06:43:00.000Z',
  };
  const echoed = classifyInboxWrite(reminder.text, liveClient(), { now });
  assert.equal(echoed.echo, true);
  const sameClockNextWeek = classifyInboxWrite(
    'tirsdag kl. 14:00',
    { meetingAt: '2026-10-13T12:00:00.000Z', agreedTime: true },
    { now: new Date('2026-10-13T11:39:07.000Z') },
  );
  // The booked time repeated with no yes or no: never a new booking; a person reads it.
  assert.notEqual(sameClockNextWeek.intent, 'sales_book');
  assert.equal(sameClockNextWeek.request, 'unclear');
  const booked = classifyInboxWrite(flytt.text, liveClient(), { now: new Date(flytt.mailAt) });
  assert.equal(booked.intent, 'sales_book');
  assert.equal(booked.dueAt, '2026-10-21T13:00:00.000Z');

  const clients = [liveClient()];
  const queued = markOlderSameSenderDuplicates(
    markOlderSchedulingDuplicates([flytt, reminder], { now, clients }),
    { now, clients },
  );
  assert.equal(Boolean(queued.find((row) => row.id === 'imap-echo-old').skipWrite), false);

  const sent = [];
  const out = await backfillInboxReplies({
    apply: true,
    now,
    clients,
    items: inboxStore.listInboxItems(),
    listImap: async () => ({ skipped: false, messages: [flytt, reminder] }),
    listSent: async () => [],
    categorize: categorizeEmailHeuristic,
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
  });
  assert.equal(out.results.find((row) => row.id === 'imap-echo-new').reason, 'meeting-echo');
  // Backfill never moves a meeting from old mail: the card may have changed since.
  assert.equal(out.results.find((row) => row.id === 'imap-echo-old').wrote, false);
  assert.equal(out.results.find((row) => row.id === 'imap-echo-old').reason, 'stale-mail');
  assert.equal(sent.length, 0);
  assert.equal(liveClient().meetingAt, '2026-10-19T13:00:00.000Z');
  const row = inboxStore.listInboxItems({ salesClientId: client.id }).find((item) => item.messageId === 'imap-echo-old:write');
  assert.equal(row.status, 'needs_human');
});

test('machine mail is skipped from MIME/headers, not from the subject line', async () => {
  const { isAutomatedMail } = await import('../lib/inbox-bot/write.js');
  const rsvpRaw = [
    'From: Spireriet <eier@spireriet.no>',
    'Subject: Godkjent: Asoldi · Online møte · SPIRERIET AS @ tor. 15. okt 2026 10am - 11am (CEST) (alexander@asoldi.com)',
    'Auto-Submitted: auto-generated',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain',
    '',
    'Spireriet has accepted this invitation.',
    '--b1',
    'Content-Type: text/calendar; method=REPLY; charset=UTF-8',
    '',
    'BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nEND:VCALENDAR\r\n',
    '--b1--',
    '',
  ].join('\r\n');
  const rsvp = parseRfc822(rsvpRaw);
  assert.equal(rsvp.calendarMethod, 'REPLY');
  assert.equal(rsvp.attachmentNames.includes('invite.ics'), false);
  assert.equal(isAutomatedMail(rsvp), true);
  assert.equal(isAutomatedMail({
    subject: 'Godkjent: logoen er ferdig',
    from: 'eier@spireriet.no',
    text: 'Kan vi ta tirsdag kl 14?',
    listId: '<team@spireriet.no>',
    precedence: 'list',
  }), false);
  assert.equal(isAutomatedMail({
    from: 'Mailer-Daemon <mailer-daemon@googlemail.com>',
    subject: 'Delivery Status Notification (Failure)',
    contentType: 'multipart/report; report-type=delivery-status',
  }), true);
  assert.equal(isAutomatedMail({
    from: 'Kari <kari@example.no>',
    autoSubmitted: 'auto-replied',
    text: 'Jeg er på ferie.',
  }), true);

  const client = seedClient({ id: 'sale-rsvp-1', contactEmail: 'eier@spireriet.no' });
  // A booking is always for the card's own sales rep.
  sales.updateSalesClient(client.id, { ownerId: 'sales:rep-1' });
  const sent = [];
  await ingestInboxMessage({
    id: 'imap-rsvp-ok',
    mailbox: 'alexander@asoldi.com',
    from: rsvp.from,
    subject: rsvp.subject,
    text: rsvp.text,
    calendarMethod: rsvp.calendarMethod,
    autoSubmitted: rsvp.autoSubmitted,
    mailAt: '2026-10-10T16:21:34.000Z',
  }, {
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
  });
  const human = await ingestInboxMessage({
    id: 'imap-rsvp-human',
    mailbox: 'alexander@asoldi.com',
    from: 'Spireriet <eier@spireriet.no>',
    subject: 'Godkjent: logoen er ferdig',
    text: 'Kan vi ta tirsdag kl 14?',
    mailAt: '2026-10-10T16:30:00.000Z',
  }, {
    now: new Date('2026-10-10T16:30:00.000Z'),
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
  });
  assert.equal(sent.length, 1);
  assert.equal(human.write?.kind || human.kind, 'sales_book');
});

test('failed send stamps the card; changing the email clears it', () => {
  const client = seedClient({ id: 'sale-bounce-1', contactEmail: 'bad@example.no' });
  sales.noteSalesContactEmailSend({ to: 'bad@example.no', ok: false, error: '550 unknown recipient' });
  assert.match(sales.getSalesClientById(client.id).contactEmailError.message, /550/);
  sales.updateSalesClient(client.id, { contactEmail: 'good@example.com' });
  assert.equal(sales.getSalesClientById(client.id).contactEmailError, null);
});

test('walk-away asks why, offers a chat, and a second no closes politely', async () => {
  const { mergeWriteDecision, polishInboxReply } = await import('../lib/inbox-bot/decide.js');
  assert.equal(polishInboxReply('Helt i orden. Møtet er 30 minutter. Vi tar den av.'), 'Helt i orden. Vi tar den av.');
  const merged = mergeWriteDecision(
    { request: 'cancel', cancel: true },
    { request: 'not_interested', reply: 'Skjønner. Kan jeg spørre hva som gjorde at det ikke ble aktuelt?' },
  );
  assert.equal(merged.request, 'cancel');
  assert.equal(merged.needsHuman, false);

  const client = seedClient({ id: 'sale-walkaway-1', contactEmail: 'drop@example.com' });
  const sent = [];
  const result = await ingestInboxMessage({
    id: 'imap-walkaway-1',
    mailbox: 'alexander@asoldi.com',
    from: 'drop@example.com',
    subject: 'Re: møte',
    text: 'Vi dropper hele greia, ikke interessert.',
    mailAt: '2026-10-15T12:00:00.000Z',
  }, {
    now: new Date('2026-10-15T12:00:00.000Z'),
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
    decideAi: async () => ({ request: 'not_interested' }),
  });
  assert.equal(result.kind, 'walk_away');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /hva som gjorde at det ikke ble aktuelt/i);
  assert.match(sent[0].text, /uforpliktende prat/i);
  assert.match(sent[0].text, /passer noe av dette: .*\d{2}:\d{2}/i);
  assert.equal(/tar vi den av kalenderen|om en uke|30 minutt/i.test(sent[0].text), false);
  const live = sales.getSalesClientById(client.id);
  const checkup = (live.nextActions || []).find((row) => /oppsjekk/i.test(row.name || ''));
  assert.ok(checkup);
  assert.equal(checkup.format, 'ring');
  assert.equal(checkup.dueAt, '2026-10-22T07:00:00.000Z');

  const again = await ingestInboxMessage({
    id: 'imap-walkaway-2',
    mailbox: 'alexander@asoldi.com',
    from: 'drop@example.com',
    subject: 'Re: møte',
    text: 'Nei takk, ikke interessert.',
    mailAt: '2026-10-15T14:00:00.000Z',
  }, {
    now: new Date('2026-10-15T14:00:00.000Z'),
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
    // With an AI configured, a card change waits for its answer; it agrees here.
    decideAi: async () => ({ request: 'not_interested' }),
  });
  assert.equal(again.kind, 'walk_away_final');
  assert.equal(/passer noe av dette|\d{2}:\d{2}/i.test(sent[1].text), false);
  assert.match(sent[1].text, /aktuelt senere/i);
});

test('client who cannot know yet gets a follow-up action, not a meeting time', async () => {
  const client = seedClient({ id: 'sale-unsure-1', contactEmail: 'usikker@example.com' });
  const sent = [];
  const result = await ingestInboxMessage({
    id: 'imap-unsure-1',
    mailbox: 'alexander@asoldi.com',
    from: 'usikker@example.com',
    subject: 'Re: møte',
    text: 'Vet ikke helt ennå hva som passer. Kan du sende en sms om tre dager?',
    mailAt: '2026-10-15T12:00:00.000Z',
  }, {
    now: new Date('2026-10-15T12:00:00.000Z'),
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
    decideAi: async () => ({ request: 'not_now' }),
  });
  assert.equal(result.kind, 'sales_call');
  assert.equal(sent[0].text, 'Helt greit. Da sender jeg deg en melding på mandag, så tar vi det derfra.');
  const live = sales.getSalesClientById(client.id);
  const checkup = (live.nextActions || []).find((row) => /oppsjekk/i.test(row.name || '') && !row.doneAt);
  assert.ok(checkup);
  assert.equal(checkup.format, 'sms');
  assert.equal(checkup.dueAt, '2026-10-19T07:00:00.000Z');
  assert.match(checkup.note, /^Bot: Kunden kan ikke avtale møtetid nå\. Bot lovet å ta kontakt på mandag\.\nKunden skrev: «Vet ikke helt ennå/);
  assert.equal(Boolean(live.agreedTime), false);

  const { classifyInboxWrite, pullInVagueDay } = await import('../lib/inbox-bot/write.js');
  const asOf = { now: new Date('2026-10-15T12:00:00.000Z') };
  const laterText = 'Ikke aktuelt akkurat nå, ta kontakt om en måned';
  const later = classifyInboxWrite(laterText, {}, asOf);
  assert.equal(later.intent, 'sales_call');
  assert.equal(later.request, 'not_now');
  assert.equal(pullInVagueDay(later.day, laterText, asOf).ymd, '2026-11-09');
  const reasonText = 'Vi er på ferie, ta kontakt om en måned';
  const withReason = classifyInboxWrite(reasonText, {}, asOf);
  assert.equal(pullInVagueDay(withReason.day, reasonText, asOf).ymd, '2026-11-14');
  assert.equal(classifyInboxWrite('Vi dropper hele greia, ikke interessert', {}).intent, 'walk_away');
});

test('first mailbox read only sets the baseline; older mail is never answered', async () => {
  const { listNewMailboxMessages } = await import('../lib/inbox-bot/mail.js');
  const processed = new Set();
  let baseline = '';
  const deps = (messages, now) => ({
    listImap: async () => ({ skipped: false, messages }),
    isProcessed: (_mailbox, id) => processed.has(id),
    markProcessed: (_mailbox, id) => processed.add(id),
    getBaseline: () => baseline,
    setBaseline: (_mailbox, at, ids) => { baseline = at; ids.forEach((id) => processed.add(id)); },
    now: () => new Date(now),
  });
  process.env.INBOX_IMAP_ALEXANDER_PASS = 'test-only';
  try {
    const old = [{ id: 'imap:a:uid:1', mailAt: 'Thu, 15 Oct 2026 10:00:00 +0200' }];
    const first = await listNewMailboxMessages('alexander@asoldi.com', deps(old, '2026-10-15T12:00:00.000Z'));
    assert.equal(first.reason, 'baseline');
    assert.equal(first.messages.length, 0);

    const late = { id: 'imap:a:uid:2', mailAt: 'Thu, 15 Oct 2026 11:00:00 +0200' };
    const fresh = { id: 'imap:a:uid:3', mailAt: 'Thu, 15 Oct 2026 15:00:00 +0200' };
    const second = await listNewMailboxMessages('alexander@asoldi.com', deps([...old, late, fresh], '2026-10-15T14:00:00.000Z'));
    assert.deepEqual(second.messages.map((row) => row.id), ['imap:a:uid:3']);
    assert.equal(processed.has('imap:a:uid:2'), true);
  } finally {
    delete process.env.INBOX_IMAP_ALEXANDER_PASS;
  }
});

test('real-mail fixes: "kl 1400", busy window, only offered times, a question is not a call', async () => {
  const { parseWorkshopTimeHeuristic } = await import('../lib/workshop-time-parse.js');
  const { clientBusyBlocks, replyTimesMatch } = await import('../lib/inbox-bot/write.js');
  const { mergeWriteDecision } = await import('../lib/inbox-bot/decide.js');
  const tue = parseWorkshopTimeHeuristic('Kan vi utsette til nezte tirsdag kl 1400?', { now: new Date('2026-10-13T10:00:00.000Z') });
  assert.equal(tue.dueAt, '2026-10-20T12:00:00.000Z');
  assert.deepEqual(clientBusyBlocks('Er opptatt fra ca 11-14. Ellers ledig.', { ymd: '2026-10-16' }), [
    { start: '2026-10-16T09:00:00.000Z', end: '2026-10-16T12:00:00.000Z' },
  ]);
  const slots = ['2026-10-16T07:00:00.000Z', '2026-10-16T08:00:00.000Z'];
  assert.equal(replyTimesMatch('Fredag passer — kl. 09:00 eller 10:00?', slots), true);
  assert.equal(replyTimesMatch('Vi tar det tirsdag kl. 14 – passer det?', slots), false);
  const merged = mergeWriteDecision({ request: 'question' }, { request: 'call', reply: 'Det gjelder et kort online møte om nettsiden.' });
  assert.equal(merged.request, 'question');
  assert.equal(merged.reply, 'Det gjelder et kort online møte om nettsiden.');
});

test('every client mail goes past the Kundedata filer; only mail with facts is kept until the portal is connected', async () => {
  const seen = [];
  const interpretNote = async (text) => {
    seen.push(text);
    return /åpent/.test(text) ? normalizeNote({ hoursText: 'mandag-fredag 10:00-18:00' }) : null;
  };
  const client = seedClient({ id: 'sale-facts-1', contactEmail: 'fakta@example.com' });
  const deps = {
    now: new Date('2026-10-15T12:00:00.000Z'),
    sendEmail: async () => {},
    queryBusy: async () => ({ busy: [] }),
    decideAi: async () => ({}),
    interpretNote,
  };
  await ingestInboxMessage({
    id: 'imap-facts-1',
    mailbox: 'alexander@asoldi.com',
    from: 'fakta@example.com',
    subject: 'Re: møte',
    text: 'Torsdag passer. Vi har åpent man-fre 10-18. > Hei, her er Asoldi sin invitasjon',
    mailAt: '2026-10-15T12:00:00.000Z',
  }, deps);
  await ingestInboxMessage({
    id: 'imap-facts-2',
    mailbox: 'alexander@asoldi.com',
    from: 'fakta@example.com',
    subject: 'Re: møte',
    text: 'Takk, vi snakkes på torsdag.',
    mailAt: '2026-10-15T13:00:00.000Z',
  }, deps);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].includes('Asoldi sin invitasjon'), false);
  const staged = inboxStore.listInboxItems({ salesClientId: client.id, status: 'staged' });
  assert.equal(staged.length, 1);
  assert.match(staged[0].text, /åpent man-fre 10-18/);
  assert.deepEqual(staged[0].found, ['opening-hours']);
});

test('every attachment format reaches the Kundedata filer as text', async () => {
  const AdmZip = (await import('adm-zip')).default;
  const xlsx = await import('xlsx');
  const PDFDocument = (await import('pdfkit')).default;
  const { fileClientElements } = await import('../lib/inbox-bot/apply-elements.js');
  const zip = (entries) => {
    const archive = new AdmZip();
    for (const [name, body] of Object.entries(entries)) archive.addFile(name, Buffer.from(body));
    return archive.toBuffer();
  };
  const pdf = await new Promise((resolve) => {
    const doc = new PDFDocument();
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.text('Markpdf: vi holder til i Storgata 12, og har en lang tekst her slik at den leses.');
    doc.end();
  });
  const sheet = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(sheet, xlsx.utils.aoa_to_sheet([['Markxlsx', 'Pizza', '149 kr']]), 'Meny');
  const wordBinary = Buffer.concat([Buffer.alloc(512, 0), Buffer.from('Markdoc vi selger sykler i Oslo', 'utf16le'), Buffer.alloc(256, 0)]);
  const files = [
    { originalName: 'info.txt', buffer: Buffer.from('Marktxt åpent man-fre') },
    { originalName: 'meny.csv', buffer: Buffer.from('Markcsv,Pizza,149 kr') },
    { originalName: 'om-oss.docx', buffer: zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:p><w:t>Markdocx historien vår</w:t></w:p>' }) },
    { originalName: 'om-oss.odt', buffer: zip({ mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml': '<text:p>Markodt teksten</text:p>' }) },
    { originalName: 'pitch.pptx', buffer: zip({ '[Content_Types].xml': '<Types/>', 'ppt/slides/slide1.xml': '<a:t>Markpptx lysbilde</a:t>' }) },
    { originalName: 'gammel.doc', buffer: wordBinary },
    { originalName: 'notat.rtf', buffer: Buffer.from('{\\rtf1\\ansi Markrtf notat}') },
    { originalName: 'side.html', buffer: Buffer.from('<html><body><p>Markhtml side</p></body></html>') },
    { originalName: 'priser.xlsx', buffer: xlsx.write(sheet, { type: 'buffer', bookType: 'xlsx' }) },
    { originalName: 'brosjyre.pdf', buffer: pdf },
  ];
  let read = '';
  const row = await fileClientElements({
    salesClient: { id: 'sale-formats-1' },
    mailbox: 'alexander@asoldi.com',
    messageId: 'imap-formats-1',
    text: 'Her er alt vi har.',
    files,
    elements: [],
    interpret: async (text) => {
      read = text;
      return normalizeNote({ fields: { companyAddress: 'Storgata 12, Oslo' } });
    },
  });
  for (const mark of ['Marktxt', 'Markcsv', 'Markdocx', 'Markodt', 'Markpptx', 'Markdoc ', 'Markrtf', 'Markhtml', 'Markxlsx', 'Markpdf']) {
    assert.ok(read.includes(mark), `${mark} missing from what the filer read`);
  }
  assert.equal(row.status, 'staged');
  assert.equal(row.stagedFiles.length, files.length);
  assert.deepEqual(row.found, ['address']);
});

test('signature images and calendar invites are not client files; real attachments and photos are', () => {
  const categorize = categorizeEmailHeuristic;
  const part = (headers, body) => [...headers, '', body];
  const raw = [
    'From: Kari <kari@example.no>',
    'Subject: Re: møte',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1', ...part(['Content-Type: text/plain'], 'Takk!'),
    '--b1', ...part(['Content-Type: image/png; name="image001.png"', 'Content-Disposition: inline; filename="image001.png"', 'Content-ID: <image001@x>', 'Content-Transfer-Encoding: base64'], Buffer.alloc(2000, 1).toString('base64')),
    '--b1', ...part(['Content-Type: image/jpeg; name="IMG_1234.jpg"', 'Content-Disposition: inline; filename="IMG_1234.jpg"', 'Content-ID: <photo@x>', 'Content-Transfer-Encoding: base64'], Buffer.alloc(60_000, 1).toString('base64')),
    '--b1', ...part(['Content-Type: text/calendar; method=REPLY; name="invite.ics"', 'Content-Disposition: attachment; filename="invite.ics"'], 'BEGIN:VCALENDAR'),
    '--b1', ...part(['Content-Type: application/msword; name="meny.doc"', 'Content-Disposition: attachment; filename="meny.doc"', 'Content-Transfer-Encoding: base64'], Buffer.from('x').toString('base64')),
    '--b1--',
    '',
  ].join('\r\n');
  const parsedInvite = parseRfc822(raw);
  assert.deepEqual(parsedInvite.attachmentNames, ['IMG_1234.jpg', 'meny.doc']);
  assert.equal(parsedInvite.calendarMethod, 'REPLY');
  for (const name of ['meny.doc', 'pitch.pptx', 'om-oss.odt', 'notat.rtf', 'video.mov']) {
    assert.equal(categorize({ subject: 'Fil', text: 'Her', attachmentNames: [name] }).kind, 'client_elements', name);
  }
  assert.equal(categorize({ subject: 'Re', text: 'Takk', attachmentNames: ['invite.ics'] }).kind, 'other');
});

test('a time that has passed is never booked and bot actions never land in the past', async () => {
  const { futureDue, botNote } = await import('../lib/inbox-bot/write.js');
  assert.equal(futureDue('2026-10-01T07:00:00.000Z', new Date('2026-10-15T12:00:00.000Z')), '2026-10-16T07:00:00.000Z');
  assert.equal(botNote('Kunden avlyste.', { summary: 'Kunden lurte på hva møtet gjaldt, og ba oss ringe.', clientText: 'Ring meg' }),
    'Bot: Kunden lurte på hva møtet gjaldt, og ba oss ringe.\nKunden skrev: «Ring meg»');
  const client = seedClient({ id: 'sale-past-1', contactEmail: 'gammel@example.com' });
  const sent = [];
  const result = await ingestInboxMessage({
    id: 'imap-past-1',
    mailbox: 'alexander@asoldi.com',
    from: 'gammel@example.com',
    subject: 'Re: møte',
    text: 'Kan vi ta det 2.10 kl 14?',
    mailAt: '2026-10-15T12:00:00.000Z',
  }, {
    now: new Date('2026-10-15T12:00:00.000Z'),
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
    upsert: async () => { throw new Error('must not book'); },
    decideAi: async () => ({ request: 'reschedule_day' }),
  });
  assert.equal(result.write?.kind || result.kind, 'sales_propose');
  assert.equal(Boolean(sales.getSalesClientById(client.id).agreedTime), false);
  assert.match(sent[0].text, /passer noe av dette/i);
});

test('a book goes through the rep move chain for the assigned sales rep', async () => {
  const client = seedClient({ id: 'sale-cal-upsert', contactEmail: 'cal-up@example.com' });
  sales.updateSalesClient(client.id, { ownerId: 'sales:alexander-id' });
  const moves = [];
  const sent = [];
  const result = await ingestInboxMessage({
    id: 'imap-cal-upsert',
    mailbox: 'alexander@asoldi.com',
    from: 'cal-up@example.com',
    subject: 'Møte',
    text: 'Kan vi ta onsdag kl 15?',
    mailAt: '2026-10-18T10:00:00.000Z',
  }, {
    now: new Date('2026-10-18T10:00:00.000Z'),
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
    decideAi: async () => ({ request: 'reschedule' }),
    moveMeeting: async (live, dueAt, options) => {
      moves.push({ id: live.id, ownerId: live.ownerId, dueAt, note: options.note });
      return { ok: true, client: live, confirmationSent: true, error: '' };
    },
  });
  assert.equal(result.write?.kind || result.kind, 'sales_book');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].ownerId, 'sales:alexander-id');
  assert.equal(moves[0].dueAt, '2026-10-21T13:00:00.000Z');
  assert.match(moves[0].note, /^Bot:/);
  // The rep chain sent the branded confirmation; the bot adds no second mail.
  assert.equal(sent.length, 0);
});

test('a book still lands if Google calendar is disconnected', async () => {
  const client = seedClient({ id: 'sale-cal-off', contactEmail: 'cal-off@example.com' });
  // Deliberate: with an assigned rep, a free/busy error still books (the rep chain sends the invite).
  sales.updateSalesClient(client.id, { ownerId: 'sales:rep-1' });
  const sent = [];
  const result = await ingestInboxMessage({
    id: 'imap-cal-off',
    mailbox: 'alexander@asoldi.com',
    from: 'cal-off@example.com',
    subject: 'Møte',
    text: 'Kan vi ta onsdag kl 15?',
    mailAt: '2026-10-18T10:00:00.000Z',
  }, {
    now: new Date('2026-10-18T10:00:00.000Z'),
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => { throw new Error('Google Calendar account is not connected yet.'); },
  });
  assert.equal(sent.length, 1);
  assert.equal(result.write?.kind || result.kind, 'sales_book');
  assert.equal(sales.getSalesClientById(client.id).meetingAt, '2026-10-21T13:00:00.000Z');
});

test('live ingest uses mailAt for neste uke even when caller omits now', async () => {
  const client = seedClient({ id: 'sale-mailat-now', contactEmail: 'mailat-now@example.com' });
  sales.updateSalesClient(client.id, { ownerId: 'sales:rep-1' });
  const sent = [];
  const result = await ingestInboxMessage({
    id: 'imap-mailat-now',
    mailbox: 'alexander@asoldi.com',
    from: 'mailat-now@example.com',
    subject: 'Sv: Invitasjon',
    text: 'Kan vi flytte møtet til onsdag neste uke istedet? Gjerne kl. 15.',
    mailAt: '2026-10-18T20:44:00.000Z',
  }, {
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
    decideAi: async () => ({ request: 'reschedule' }),
    realNow: new Date('2026-10-18T20:45:00.000Z'),
  });
  assert.equal(result.write?.kind || result.kind, 'sales_book');
  assert.equal(sales.getSalesClientById(client.id).meetingAt, '2026-10-21T13:00:00.000Z');
  assert.equal(sent.length, 1);
});

test('backfill parses neste uke from the mail date, not from today, and never moves the meeting', async () => {
  const client = seedClient({ id: 'sale-bf-week', contactEmail: 'week-bf@example.com' });
  sales.updateSalesClient(client.id, { meetingAt: '2026-10-19T13:00:00.000Z', agreedTime: true, ownerId: 'sales:rep-1' });
  const sent = [];
  const run = (apply) => backfillInboxReplies({
    apply,
    now: new Date('2026-10-19T08:00:00.000Z'),
    clients: [sales.getSalesClientById(client.id)],
    items: [],
    listImap: async () => ({
      skipped: false,
      messages: [{
        id: 'imap-bf-week',
        mailbox: 'alexander@asoldi.com',
        from: 'week-bf@example.com',
        subject: 'Sv: Invitasjon',
        text: 'Kan vi flytte møtet til onsdag neste uke istedet? Gjerne kl. 15.',
        mailAt: '2026-10-18T20:44:00.000Z',
      }],
    }),
    listSent: async () => [],
    categorize: categorizeEmailHeuristic,
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
  });
  const dry = await run(false);
  assert.equal(dry.results[0].dueAt, '2026-10-21T13:00:00.000Z');
  const out = await run(true);
  assert.equal(out.results[0].wrote, false);
  assert.equal(out.results[0].reason, 'stale-mail');
  assert.equal(sales.getSalesClientById(client.id).meetingAt, '2026-10-19T13:00:00.000Z');
  assert.equal(sent.length, 0);
});

test('backfill apply records a thrown ingest and continues', async () => {
  const client = seedClient({ id: 'sale-bf-err', contactEmail: 'err-bf@example.com' });
  const msg = {
    id: 'imap-bf-err',
    mailbox: 'alexander@asoldi.com',
    from: 'err-bf@example.com',
    subject: 'Møte',
    text: 'Kan vi ta tirsdag kl 14?',
    mailAt: '2026-10-18T10:00:00.000Z',
  };
  const out = await backfillInboxReplies({
    apply: true,
    now: new Date('2026-10-18T12:00:00.000Z'),
    clients: [client],
    items: [],
    listImap: async () => ({ skipped: false, messages: [msg] }),
    listSent: async () => [],
    categorize: async () => { throw new Error('categorize-down'); },
    sendEmail: async () => {},
    queryBusy: async () => ({ busy: [] }),
  });
  assert.equal(out.results[0].reason, 'error');
  assert.match(out.results[0].error, /categorize-down/);
});

test('UID FETCH bodies keep their stable UID', async () => {
  const { parseFetchBodies } = await import('../lib/inbox-bot/mail-imap.js');
  const block = Buffer.from('* 4 FETCH (UID 812 RFC822 {5}\r\nhello)\r\n* 5 FETCH (UID 813 RFC822 {2}\r\nhi)\r\nA1 OK\r\n', 'latin1');
  assert.deepEqual(parseFetchBodies(block), [{ uid: '812', raw: 'hello' }, { uid: '813', raw: 'hi' }]);
});

test('weekday slot picker skips the weekend', async () => {
  const { pickFreeSlotsAhead } = await import('../lib/inbox-bot/slots.js');
  const slots = pickFreeSlotsAhead({
    now: new Date('2026-10-16T16:00:00.000Z'),
    durationMin: 60,
    busy: [],
    count: 2,
    days: 5,
  });
  assert.ok(slots.length >= 2);
  assert.ok(slots.every((iso) => {
    const day = new Date(iso).getUTCDay();
    return day !== 0 && day !== 6;
  }));
  const soon = pickFreeSlotsAhead({
    now: new Date('2026-10-19T08:00:00.000Z'),
    durationMin: 60,
    busy: [{ start: '2026-10-21T07:00:00.000Z', end: '2026-10-21T09:00:00.000Z' }],
  });
  assert.deepEqual(soon, ['2026-10-21T09:00:00.000Z', '2026-10-22T07:00:00.000Z', '2026-10-23T07:00:00.000Z']);
});

test('backfill skips older same-sender, already-wrote, and outbound-after, then force-replies the rest', async () => {
  const client = seedClient({ id: 'sale-backfill-1', contactEmail: 'marie-backfill@example.com' });
  const now = new Date('2026-10-16T12:00:00.000Z');
  const older = {
    id: 'imap-backfill-old',
    mailbox: 'alexander@asoldi.com',
    from: 'marie-backfill@example.com',
    subject: 'Avlys',
    text: 'Jeg må avlyse møtet i morgen.',
    mailAt: '2026-10-15T10:00:00.000Z',
  };
  const newer = {
    ...older,
    id: 'imap-backfill-new',
    text: 'Jeg må avlyse møtet i morgen. Mvh Marie',
    mailAt: '2026-10-16T09:00:00.000Z',
  };
  const other = {
    id: 'imap-backfill-other',
    mailbox: 'alexander@asoldi.com',
    from: 'marie-backfill@example.com',
    subject: 'Logo',
    text: 'Her er logoen',
    mailAt: '2026-10-14T09:00:00.000Z',
  };
  const queued = markOlderSameSenderDuplicates(markOlderSchedulingDuplicates([older, newer, other], { now }));
  assert.equal(queued.find((row) => row.id === 'imap-backfill-old').skipWrite, true);
  assert.equal(queued.find((row) => row.id === 'imap-backfill-other').skipWrite, true);
  assert.equal(Boolean(queued.find((row) => row.id === 'imap-backfill-new').skipWrite), false);

  inboxStore.appendInboxItem({
    kind: 'sales_propose',
    mailbox: 'alexander@asoldi.com',
    messageId: 'imap-already-wrote:write',
    salesClientId: client.id,
    from: 'marie-backfill@example.com',
    status: 'applied',
  });
  assert.equal(inboxAlreadyAnswered({
    id: 'imap-already-wrote',
    from: 'marie-backfill@example.com',
    mailAt: '2026-10-14T08:00:00.000Z',
  }, { items: inboxStore.listInboxItems(), sent: [], client }).reason, 'already-wrote');
  assert.equal(inboxAlreadyAnswered({
    id: 'imap-sent-after',
    from: 'marie-backfill@example.com',
    mailAt: '2026-10-14T08:00:00.000Z',
  }, {
    items: [],
    sent: [{ to: 'marie-backfill@example.com', mailAt: '2026-10-15T08:00:00.000Z' }],
    client,
  }).reason, 'outbound-after');

  inboxStore.markProcessed('alexander@asoldi.com', newer.id);
  const sent = [];
  const out = await backfillInboxReplies({
    apply: true,
    now,
    clients: [client],
    items: inboxStore.listInboxItems(),
    listImap: async () => ({ skipped: false, messages: [older, newer, other] }),
    listSent: async () => [],
    categorize: categorizeEmailHeuristic,
    sendEmail: async (mail) => { sent.push(mail); },
    queryBusy: async () => ({ busy: [] }),
  });
  assert.equal(out.results.find((row) => row.id === 'imap-backfill-old').reason, 'older-same-thread');
  assert.equal(out.results.find((row) => row.id === 'imap-backfill-other').reason, 'older-same-thread');
  assert.equal(sent.length, 1);
  assert.equal(out.results.find((row) => row.id === 'imap-backfill-new').wrote, true);
  assert.ok((sales.getSalesClientById(client.id).nextActions || []).some((row) => /Bot:/.test(row.note || '')));
});

test('FAQ: a link question gets the link from the card, never "it is in the invitation" when the card has none', () => {
  const now = new Date('2031-03-03T08:15:00.000Z');
  const base = { businessName: 'Cafe Nordlys', agreedTime: true, meetingAt: '2031-03-06T09:00:00.000Z' };
  assert.equal(faqReply('Kan du sende meg lenken på nytt? Finner den ikke.', base, { now }), '');
  assert.equal(faqReply('jeg kan ikke åpne lenken til møtet', base, { now }), '');
  const linked = { ...base, calendar: { meetLink: 'https://meet.google.com/abc-defg-hij' } };
  assert.match(faqReply('Kan du sende meg lenken på nytt?', linked, { now }), /https:\/\/meet\.google\.com\/abc-defg-hij/);
  // "How do I join" is still answered; another platform is the rep's call.
  assert.match(faqReply('Hvordan blir jeg med på torsdag?', base, { now }), /kalenderinvitasjonen/);
  assert.equal(faqReply('Kan vi gjøre det på Teams?', linked, { now }), '');
  assert.equal(faqReply('Kan vi ta møtet fysisk i stedet?', linked, { now }), '');
});

test('new needs_human reasons have their own summaries, and a person reason survives an AI that wants to act', () => {
  assert.match(needsHumanSummary('time-unclear'), /uklart hvilket tidspunkt/);
  assert.match(needsHumanSummary('move-warning:calendar sync failed'), /sjekk at kalenderen/);
  assert.match(needsHumanSummary('no-meet-link'), /møtelenken/);
  const kept = mergeWriteDecision({ request: 'unclear', reason: 'time-unclear' }, { request: 'reschedule' });
  assert.equal(kept.needsHuman, true);
  assert.equal(kept.reason, 'time-unclear');
  const seen = mergeWriteDecision({ request: 'other', reason: 'unclear' }, { request: 'reschedule' });
  assert.equal(seen.needsHuman, true);
  assert.equal(seen.reason, 'ai-sees:reschedule');
});
