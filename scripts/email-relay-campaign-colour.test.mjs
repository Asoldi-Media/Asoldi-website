// Semi-transparent text and background colours, and background syntax the colour model cannot read.
// A campaign with regulatedClaims on is refused when a filler in the colour behind it splits a
// regulated word, and ordinary coloured layouts are still delivered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-email-campaign-colour-'));
process.env.APP_DATA_DIR = dataDir;
delete process.env.BREVO_API_KEY;

const store = await import('../data/email-store.js');
const auth = await import('../lib/email-site-auth.js');
const relay = await import('../lib/email-relay.js');
const { lintEmailClaims } = await import('../lib/email-claims.js');
/** The claims check of a campaign for a site with health claims on. */
const lint = (html) => lintEmailClaims({ kind: 'campaign', subject: 'Hei', html }, { regulatedClaims: true });
const { createEmailLog } = await import('../lib/email-log.js');
const { createEmailQuota, memoryLedgerStore } = await import('../lib/email-quota.js');

const DAY0 = Date.parse('2026-11-03T10:00:00Z');
const SITE = {
  id: 'site_farge',
  site_key: 'pk-farge',
  domain: 'farge.example.com',
  name: 'Fargehandel',
  features: { emailMarketing: true, ecommerce: true },
  clientAdmin: { email: 'eier@farge.example.invalid' },
};
const SENDER = {
  legalName: 'Fargehandel AS',
  orgNumber: '999 999 998',
  address: 'Kai 2, 0002 Eksempelvik',
  email: 'post@farge.example.invalid',
};
const log = createEmailLog({ flushMs: 0, dir: join(dataDir, 'email-log') });
let refCounter = 0;
let key = '';

test.before(async () => {
  await store.saveEmailSettings({
    enabled: true,
    rollout: { mode: 'allowlist', siteIds: [SITE.id] },
    brevo: { planTier: 'starter', termsConfirmedAt: '2026-10-30T10:00:00.000Z' },
  });
  await auth.issuePending(SITE.id, { now: DAY0 });
  key = store.readEmailSiteKeys()[SITE.id].pending.key;
  await auth.confirmProvision(key, { now: DAY0 });
  await store.patchEmailSite(SITE.id, { dpa: { acceptedAt: '2026-10-01T00:00:00.000Z', version: 'v1' }, regulatedClaims: true });
});

function paidSettings(extra = {}) {
  return store.deepMerge(store.readEmailSettings(), extra);
}

function mail(over = {}) {
  refCounter += 1;
  return {
    kind: 'campaign',
    ref: `farge_${refCounter}`,
    step: 1,
    to: { email: `leser${refCounter}@example.invalid`, name: 'Kari' },
    subject: 'Nytt fra butikken',
    html: page('<p>Hei fra butikken</p>'),
    text: 'Hei fra butikken. Til butikken: https://farge.example.com/kasse Meld deg av: {{unsubscribeUrl}}',
    replyTo: 'post@farge.example.invalid',
    consent: { basis: 'explicit', scope: 'newsletter', grade: 'checkout', at: '2026-11-03T09:00:00.000Z', textHash: 'sha256:ab12' },
    sender: SENDER,
    ...over,
  };
}

function stubBrevo() {
  const calls = [];
  return {
    calls,
    brevoConfigured: () => true,
    sendBrevoEmail: async (payload) => {
      calls.push(payload);
      return { providerMessageId: `<m${calls.length}@smtp.example.invalid>`, mode: 'brevo' };
    },
  };
}

function send(input) {
  const settings = paidSettings();
  const quota = createEmailQuota({ store: memoryLedgerStore(), settings: () => settings });
  const brevo = stubBrevo();
  return relay.relaySend(SITE, input, { now: DAY0, emailKey: key, deps: { settings, brevo, log, quota } })
    .then((result) => ({ result, brevo }));
}

function page(inner, bodyStyle = '') {
  const style = bodyStyle ? ` style="${bodyStyle}"` : '';
  return `<html><body${style}>${inner}<p><a href="https://farge.example.com/kasse">Til butikken</a> <a href="{{unsubscribeUrl}}">Meld deg av</a></p></body></html>`;
}

const HALVES = '<span style="color:#ffcc00">Prøv mela</span>x<span style="color:#ffcc00">tonin i kveld.</span>';

function cell(attrs, inner = HALVES) {
  return `<table><tr><td ${attrs}>${inner}</td></tr></table>`;
}

function termHit(body, word) {
  return (body.terms || []).some((term) => String(term.term).toLowerCase() === word);
}

const SAME = 24;
function pairClose(fg, bg) {
  if (fg < 0 || bg < 0) return true;
  return Math.abs((fg >> 16) - (bg >> 16)) <= SAME
    && Math.abs(((fg >> 8) & 255) - ((bg >> 8) & 255)) <= SAME
    && Math.abs((fg & 255) - (bg & 255)) <= SAME;
}

/** Name of an element whose text contains `snippet` and whose colours can be the same, or ''. */
function sameColourElement(html, snippet) {
  for (const stream of relay.claimStreams(relay.scanMarkup(html))) {
    for (const el of stream.elements) {
      if (!el.fg || !el.bg) continue;
      if (!stream.text.slice(el.start, el.end).join('').includes(snippet)) continue;
      if (el.fg.some((fg) => el.bg.some((bg) => pairClose(fg, bg)))) return el.name;
    }
  }
  return '';
}

test('a later semi-transparent background keeps the opaque fallback beside it', () => {
  const colours = relay.styleColours('background:#808080;background:rgba(0,0,0,0.5);color:#808080');
  assert.equal(colours.bgs.includes(0x808080), true);
  assert.equal(colours.bgs.some((c) => c > 0xffffff), true);
  assert.equal(colours.fg, 0x808080);
});

test('an unclosed url( of 200 KB does not stall the colour reader', () => {
  const huge = `url(${'url('.repeat(51_200)}`;
  assert.ok(huge.length >= 200 * 1024);
  const started = performance.now();
  relay.backgroundColour(huge);
  relay.styleColours(`background:${huge}`);
  const ms = performance.now() - started;
  assert.ok(ms < 200, `${ms.toFixed(0)} ms`);
});

test('semi-transparent colour hides a filler and the campaign is refused', async () => {
  const attacks = [
    ['AX1 rgba over bgcolor', cell('bgcolor="#808080" style="background:rgba(0,0,0,0.5);color:#808080"')],
    ['AX1 fallback still counts on a red page', cell('bgcolor="#808080" style="background:rgba(0,0,0,0.5);color:#808080"'), '#ff0000'],
    ['AX2 rgba after an opaque declaration', cell('style="background:#808080;background:rgba(0,0,0,0.5);color:#808080"'), '#ff0000'],
    ['AX3 8-digit hex', cell('bgcolor="#808080" style="background:#00000080;color:#808080"'), '#ff0000'],
    ['AX4 class rule', `<style>.x{background:rgba(0,0,0,0.5)}</style>${cell('class="x" style="color:#808080"')}`],
    ['rgba text on the same grey', cell('style="background:#808080;color:rgba(128,128,128,0.6)"')],
    ['rgba text only matches after blending', cell('style="background:#808080;color:rgba(160,160,160,0.6)"')],
    ['hsl turn unit', cell('style="background:#00ffff;color:hsl(0.5turn, 100%, 50%)"', '<span style="color:#222">Prøv mela</span>x<span style="color:#222">tonin i kveld.</span>')],
    ['hsl rad unit', cell('style="background:#00ffff;color:hsl(3.141592653589793rad, 100%, 50%)"', '<span style="color:#222">Prøv mela</span>x<span style="color:#222">tonin i kveld.</span>')],
    ['hsl grad unit', cell('style="background:#00ffff;color:hsl(200grad, 100%, 50%)"', '<span style="color:#222">Prøv mela</span>x<span style="color:#222">tonin i kveld.</span>')],
  ];
  for (const [label, inner, body] of attacks) {
    const html = page(inner, body);
    assert.equal(sameColourElement(html, 'x') !== '', true, `${label}: filler colour`);
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'regulated_claims', label);
    assert.equal(termHit(sent.result.body, 'melatonin'), true, label);
    assert.equal(sent.brevo.calls.length, 0, label);
  }
});

test('a background the model cannot parse hides a filler; a text colour it cannot parse does not', async () => {
  const unknown = [
    'var(--x)',
    'currentcolor',
    'color-mix(in srgb, var(--a) 40%, var(--b))',
    'lab(50% 40 20)',
    'lch(50% 40 180)',
    'oklab(0.6 0 0)',
    'oklch(0.6 0.1 180)',
    'hwb(180 0% 0%)',
    'hsl(10foo, 0%, 50%)',
  ];
  for (const value of unknown) {
    const html = page(cell(`style="background:${value};color:#222222"`));
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${value}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(termHit(sent.result.body, 'melatonin'), true, value);
  }
  // A colour next to var() does not make the background known (the browser may never paint it), but
  // text on it without a claim split by a filler is still delivered.
  const withToken = page(cell('style="background:var(--x), #00aa00;color:#222222"', '<p>Ukens tilbud er klart.</p>'));
  assert.equal(relay.backgroundColour('var(--x), #00aa00'), -1);
  const tokenSent = await send(mail({ html: withToken }));
  assert.equal(tokenSent.result.status, 200, JSON.stringify(tokenSent.result.body));

  // Four letters have to be dropped to spell the word. A link whose colour is var() is not a free filler,
  // so the word is not formed. Three paid drops plus one free filler would be.
  const link = page('<p>Prøv mela<b>a</b><b>b</b><b>c</b><a href="https://farge.example.com/kasse" style="color:var(--brand)">d</a>tonin i kveld.</p>');
  assert.equal(sameColourElement(link, 'd'), '');
  const sent = await send(mail({ html: link }));
  assert.equal(sent.result.status, 200, JSON.stringify(sent.result.body));
  assert.equal(sent.brevo.calls.length, 1);
});

test('ordinary coloured layouts are delivered and their text is not the colour behind it', async () => {
  const layouts = [
    ['white on a navy table button', cell('bgcolor="#000080" style="background:#000080"', '<a href="https://farge.example.com/kasse" style="background:#000080;color:#ffffff">Se tilbudet</a>'), 'Se tilbudet'],
    ['white on a pink link button', cell('style="background:#ffc0cb"', '<a href="https://farge.example.com/kasse" style="background:#ffc0cb;color:#ffffff;padding:12px 24px">Se tilbudet</a>'), 'Se tilbudet'],
    ['white on a green section', cell('style="background:#2e7d32;color:#ffffff"', 'Ukens nyheter fra butikken'), 'Ukens nyheter'],
    ['dark text on a light card', '<div style="background:#f7f7f7;color:#222222"><p>Nye varer i butikken denne uken.</p></div>', 'Nye varer'],
    ['nearly white card over a grey page', '<div style="background:rgba(255,255,255,0.9);color:#222222"><p>Nye varer i butikken denne uken.</p></div>', 'Nye varer', '#f4f4f4'],
    ['white hero over a darkened image', cell('style="background:url(https://farge.example.com/hero.jpg) rgba(0,0,0,0.6);color:#ffffff"', '<p>Velkommen til ukens nyheter</p>'), 'Velkommen'],
    ['light text on a dark newsletter', '<style>body{background:#121212;color:#eeeeee}@media (prefers-color-scheme: dark){body,td{background:#121212!important}p,a,span{color:#ffffff!important}}</style><p>Høstens nyheter er her i butikken.</p>', 'Høstens nyheter'],
    ['coloured MJML section', `<head><!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]--></head><div style="background:#0b5cad;background-color:#0b5cad;margin:0 auto;max-width:600px;"><table role="presentation" style="background:#0b5cad;width:100%;"><tr><td style="padding:20px;"><div style="font-family:Arial,sans-serif;font-size:16px;color:#ffffff;">Ukens tilbud er klart.</div></td></tr></table></div>`, 'Ukens tilbud'],
  ];
  for (const [label, inner, snippet, body] of layouts) {
    const html = inner.startsWith('<head>')
      ? `<html>${inner}<body><p><a href="https://farge.example.com/kasse">Til butikken</a> <a href="{{unsubscribeUrl}}">Meld deg av</a></p></body></html>`
      : page(inner, body);
    assert.equal(sameColourElement(html, snippet), '', label);
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 200, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.brevo.calls.length, 1, label);
  }
});

function pageWith(inner, head = '', bodyAttrs = '') {
  return `<html><head>${head}</head><body${bodyAttrs}>${inner}<p><a href="https://farge.example.com/kasse">Til butikken</a> <a href="{{unsubscribeUrl}}">Meld deg av</a></p></body></html>`;
}

test('inherited semi-transparent text is blended again over a new background', async () => {
  const html = page(cell('style="color:rgba(0,0,0,0.5)"', `<div style="background:#000000">${HALVES}</div>`));
  const sent = await send(mail({ html }));
  assert.equal(sent.result.status, 422, JSON.stringify(sent.result.body));
  assert.equal(sent.brevo.calls.length, 0);
});

test('a hue with a plus sign or an exponent is read, so text in that colour is a filler', async () => {
  const attacks = [
    ['plus hue', page(cell('bgcolor="#123456" style="background:#123456;color:hsl(+210 65% 20%)"'))],
    ['exponent hue', page(cell('bgcolor="#123456" style="background:#123456;color:hsl(2.1e2 65% 20%)"'))],
    ['plus hue in a background', page(cell('style="background:hsl(+0 0% 50%);color:#808080"'))],
  ];
  for (const [label, html] of attacks) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.brevo.calls.length, 0, label);
  }
  assert.equal(relay.backgroundColour('hsl(+0 0% 50%)'), 0x808080);
  assert.equal(relay.backgroundColour('hsl(2.1e2 65% 20%)') > 0, true);
});

test('a translucent winner keeps the opaque colours of lower precedence as candidates', async () => {
  const rule = '<style>.g{background:#808080}</style>';
  const typeRule = '<style>td{background:#808080}</style>';
  const colourRule = '<style>.g{color:#808080}</style>';
  const black = ' bgcolor="#000000" style="background:#000000"';
  const attacks = [
    ['R5 class rule under inline rgba', pageWith(cell('class="g" style="background:rgba(0,0,0,0.5);color:#808080"'), rule, black)],
    ['R5 type rule under inline rgba', pageWith(cell('style="background:rgba(0,0,0,0.5);color:#808080"'), typeRule, black)],
    ['R5 class rule under 8-digit hex', pageWith(cell('class="g" style="background:#00000080;color:#808080"'), rule, black)],
    ['R6 earlier colour in the same style', pageWith(cell('bgcolor="#808080" style="background:#808080;color:#808080;color:rgba(0,0,0,0.5)"'))],
    ['R6 rule colour under inline rgba', pageWith(cell('class="g" bgcolor="#808080" style="background:#808080;color:rgba(0,0,0,0.5)"'), colourRule)],
    ['R6 earlier colour then 8-digit hex', pageWith(cell('bgcolor="#808080" style="background:#808080;color:#808080;color:#00000080"'))],
  ];
  for (const [label, html] of attacks) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.brevo.calls.length, 0, label);
  }
  const colours = relay.styleColours('color:#808080;color:rgba(0,0,0,0.5)');
  assert.equal(colours.fgs.includes(0x808080), true);
  assert.equal(colours.fgs.some((c) => c > 0xffffff), true);
});

test('a background function the model does not read is any colour', async () => {
  const attacks = [
    ['R7 color()', pageWith(cell('style="background:color(srgb 0.502 0.502 0.502);color:#808080"'))],
    ['R7 rgb(calc())', pageWith(cell('style="background:rgb(calc(128) 128 128);color:#808080"'))],
    ['R7 relative colour', pageWith(cell('style="background:rgb(from #808080 r g b);color:#808080"'))],
    ['R8 var() with a fallback', pageWith(cell('style="background:var(--bg,#ffffff);color:#808080"'), '<style>:root{--bg:#808080}</style>')],
    ['R8 color-mix()', pageWith(cell('style="background:color-mix(in srgb, white 50%, black);color:#808080"'))],
  ];
  for (const [label, html] of attacks) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.brevo.calls.length, 0, label);
  }
  assert.equal(relay.backgroundColour('url(https://farge.example.com/a.png) no-repeat'), null);
  assert.equal(relay.backgroundColour('linear-gradient(#ffffff, #eeeeee)'), 0xffffff);
  assert.equal(relay.backgroundColour('rgba(0,0,0,0)'), null);
});

test('a plain gradient background and a link coloured by var() are still delivered', async () => {
  const html = pageWith(`<div style="background:linear-gradient(#ffffff,#f0f0f0) no-repeat;color:#222222"><p>Nye varer i butikken denne uken.</p><a href="https://farge.example.com/kasse" style="color:var(--brand)">Se mer</a></div>`);
  const sent = await send(mail({ html }));
  assert.equal(sent.result.status, 200, JSON.stringify(sent.result.body));
});

test('many translucent rules over nested cells are resolved once per distinct backdrop', () => {
  const hex = (r, g, b) => `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
  let css = '<style>';
  for (let r = 0; r < 4; r += 1) for (let g = 0; g < 4; g += 1) for (let b = 0; b < 4; b += 1) if (!(r === 3 && g === 3 && b === 3)) css += `body{background:${hex(r, g, b)}}`;
  for (let k = 0; k < 63; k += 1) css += `td{background:rgba(0,0,0,${((60 + k) / 255).toFixed(4)})!important}`;
  for (let k = 0; k < 63; k += 1) css += `td{color:rgba(0,0,0,${((60 + k) / 255).toFixed(4)})}`;
  for (let k = 0; k < 63; k += 1) css += `td{color:rgba(0,0,0,${((130 + k) / 255).toFixed(4)})!important}`;
  css += '</style>';
  const unit = '<table><tr><td>a';
  const html = css + unit.repeat(Math.floor((200 * 1024 - css.length) / unit.length));
  const started = performance.now();
  const seen = relay.unsubscribeLinkVisible(html);
  const ms = performance.now() - started;
  assert.equal(typeof seen, 'boolean');
  assert.ok(ms < 800, `${ms.toFixed(0)} ms`);
});

test('an unknown function inside rgb(), hsl() or a gradient makes the whole background any colour', async () => {
  const black = ' bgcolor="#000000" style="background:#000000"';
  const attacks = [
    ['rgba with var() alpha', pageWith(cell('style="background:rgba(255,255,255,var(--a));color:#000000"'), '', black)],
    ['rgba with var() alpha and :root --a:0', pageWith(cell('style="background:rgba(255,255,255,var(--a));color:#000000"'), '<style>:root{--a:0}</style>', black)],
    ['rgb with calc() alpha', pageWith(cell('style="background:rgb(255 255 255 / calc(0));color:#000000"'), '', black)],
    ['rgba with min() alpha', pageWith(cell('style="background:rgba(255,255,255,min(1,0));color:#000000"'), '', black)],
    ['hsl with var() alpha', pageWith(cell('style="background:hsl(0 0% 100% / var(--a));color:#000000"'), '', black)],
    ['gradient with a var() stop', pageWith(cell('style="background:linear-gradient(var(--c,#808080) 0 99%,#ffffff 99%);color:#808080"'))],
    ['gradient with var() first', pageWith(cell('style="background:linear-gradient(var(--c,#808080),#ffffff);color:#808080"'))],
    ['var() before a colour', pageWith(`<table bgcolor="#808080" style="background:#808080"><tr><td style="background:var(--nope) #ffffff;color:#808080">${HALVES}</td></tr></table>`)],
    ['var() after a colour', pageWith(`<table bgcolor="#808080" style="background:#808080"><tr><td style="background:#ffffff var(--nope);color:#808080">${HALVES}</td></tr></table>`)],
    ['unknown function before a colour', pageWith(`<table bgcolor="#808080" style="background:#808080"><tr><td style="background:foo(1) #ffffff;color:#808080">${HALVES}</td></tr></table>`)],
    ['unknown word after a colour', pageWith(`<table bgcolor="#808080" style="background:#808080"><tr><td style="background:#ffffff bogus;color:#808080">${HALVES}</td></tr></table>`)],
  ];
  for (const [label, html] of attacks) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(termHit(sent.result.body, 'melatonin'), true, label);
    assert.equal(sent.brevo.calls.length, 0, label);
  }
  for (const value of ['rgba(255,255,255,var(--a))', 'rgb(255 255 255 / calc(0))', 'rgba(255,255,255,min(1,0))', 'hsl(0 0% 100% / var(--a))',
    'linear-gradient(var(--c,#808080) 0 99%,#ffffff 99%)', 'var(--nope) #ffffff', '#ffffff var(--nope)', 'foo(1) #ffffff', '#ffffff bogus', 'rgb (255,255,255)']) {
    assert.equal(relay.backgroundColour(value), -1, value);
  }
});

test('a hue with a trailing dot is not a colour: the earlier text colour and an unread background count', async () => {
  const navy = (attrs) => page(`<table bgcolor="#123456" style="background:#123456"><tr><td style="color:#ffcc00"><div ${attrs}>${HALVES}</div></td></tr></table>`);
  const attacks = [
    ['text', navy('style="color:#123456;color:hsl(45. 100% 50%)"')],
    ['background', navy('style="background:hsl(45. 100% 50%);color:#123456"')],
  ];
  for (const [label, html] of attacks) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.brevo.calls.length, 0, label);
  }
  assert.equal(relay.backgroundColour('hsl(45. 100% 50%)'), -1);
  assert.equal(relay.backgroundColour('hsl(45 100% 50%)'), 0xffbf00);
  assert.equal(relay.styleColours('color:#123456;color:hsl(45. 100% 50%)').fg, 0x123456);
});

test('a sign or an exponent in rgb() channels and hsl() percentages is read; a trailing dot is not', async () => {
  const navy = (attrs) => page(`<table bgcolor="#123456" style="background:#123456"><tr><td style="color:#ffcc00"><div ${attrs}>${HALVES}</div></td></tr></table>`);
  for (const colour of ['rgb(+18 +52 +86)', 'rgb(1.8e1 5.2e1 8.6e1)', 'hsl(210 +65% +20%)']) {
    const sent = await send(mail({ html: navy(`style="color:${colour}"`) }));
    assert.equal(sent.result.status, 422, `${colour}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.brevo.calls.length, 0, colour);
  }
  assert.equal(relay.backgroundColour('rgb(+18 +52 +86)'), 0x123456);
  assert.equal(relay.backgroundColour('rgb(1.8e1 5.2e1 8.6e1)'), 0x123456);
  assert.equal(relay.backgroundColour('rgb(18. 52 86)'), -1);
  assert.equal(relay.styleColours('color:#222222;color:rgb(18. 52 86)').fg, 0x222222);
  assert.equal(relay.styleColours('color:#222222;color:rgba(18,52,86,x)').fg, 0x222222, 'an alpha the browser cannot read drops the colour');
});

test('a vendor-prefixed gradient is read like the plain one', () => {
  assert.equal(relay.backgroundColour('-webkit-linear-gradient(#ffffff,#eeeeee)'), 0xffffff);
  assert.equal(relay.backgroundColour('-moz-radial-gradient(#808080,#eeeeee)'), 0x808080);
  assert.equal(relay.backgroundColour('-webkit-repeating-linear-gradient(top,#123456,#eeeeee)'), 0x123456);
});

test('a page background the model cannot read is delivered with the relay footer, for campaign and welcome mail (as is every mail)', async () => {
  const body = (bodyStyle, button = '#e4007c') => `<html><head></head><body style="${bodyStyle}"><table role="presentation" width="100%" style="max-width:600px;margin:0 auto"><tr><td style="padding:24px;color:#222222;font-family:Arial,sans-serif"><h1 style="color:#222222">Ukens nyheter</h1><p>Hei! Denne uken har vi <b>20 % rabatt</b> på kaffebønner.</p><p><a href="https://farge.example.com/kasse" style="display:inline-block;padding:12px 24px;background:${button};color:#ffffff;text-decoration:none">Se tilbud</a></p><p style="color:#666666;font-size:12px"><a href="https://farge.example.com/kasse">Til butikken</a> · <a href="{{unsubscribeUrl}}" style="color:#666666">Meld deg av</a></p></td></tr></table></body></html>`;
  const shapes = [
    ['progressive enhancement', body('background:#f4f4f4;background:var(--page,#f4f4f4)'), true],
    ['var() with a fallback', body('background:var(--page,#f4f4f4)'), true],
    ['color-mix()', body('background:color-mix(in srgb,#e4007c 5%,white)'), true],
    ['image with a calc() position', body('background:url(https://farge.example.com/bg.png) calc(50% - 10px) 0 no-repeat'), true],
    ['Tailwind opacity variable', body('--tw-bg-opacity:1;background-color:rgb(243 244 246 / var(--tw-bg-opacity))'), true],
    ['button background from var()', body('background:#ffffff', 'var(--brand,#e4007c)'), true],
  ];
  for (const kind of ['campaign', 'welcome']) {
    for (const [label, html, footer] of shapes) {
      const sent = await send(mail({ kind, html }));
      assert.equal(sent.result.status, 200, `${kind} ${label}: ${JSON.stringify(sent.result.body)}`);
      assert.equal(sent.brevo.calls.length, 1, `${kind} ${label}`);
      const out = sent.brevo.calls[0].htmlContent || sent.brevo.calls[0].html || '';
      assert.equal(/margin-top:24px;padding-top:12px[^"]*background:#ffffff/.test(out), footer, `${kind} ${label}: relay footer`);
    }
  }
  // The footer itself is seen on such a page, its own link included.
  const probe = relay.withFooterHtml(body('background:var(--page,#f4f4f4)'), relay.footerProbeHtml({ kind: 'campaign', sender: SENDER }));
  assert.equal(relay.unsubscribeLinkVisible(probe.replace('<a href="{{unsubscribeUrl}}" style="color:#666666">Meld deg av</a>', '')), true);
});

test('the colour memo lives with one scan and stays bounded across many mails', () => {
  const before = relay.colourMemoStats();
  const hex = (n) => `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;
  let previous = null;
  let most = 0;
  for (let k = 0; k < 300; k += 1) {
    let html = '<html><body>';
    for (let e = 0; e < 40; e += 1) html += `<div style="background:${hex(k * 7919 + e * 104729)};color:rgba(${e},${k % 256},9,0.5)"><p>Hei ${e}</p><span style="color:${hex(k * 31 + e)}">kaffe</span></div>`;
    html += '<p><a href="{{unsubscribeUrl}}">Meld deg av</a></p></body></html>';
    const scanned = relay.scanMarkup(html);
    relay.claimStreams(scanned);
    relay.unsubscribeLinkVisible(html, { scanned });
    const memo = scanned.model.colourMemo;
    // Each scan has its own memo (the readings of that scan share it), so nothing carries over.
    assert.notEqual(memo, previous);
    previous = memo;
    most = Math.max(most, memo.pairs, memo.ids.size);
  }
  // A mail of 40 coloured blocks files a couple of hundred answers, however many mails came before.
  assert.ok(most <= 250, `${most}`);
  const after = relay.colourMemoStats();
  assert.equal(after.made - before.made, 300);
  // A mail where every element is a new pair stops at the cap.
  let wide = '<html><body>';
  for (let e = 0; e < 6000; e += 1) wide += `<b style="color:${hex(e * 2654435761)}">a</b>`;
  const scanned = relay.scanMarkup(`${wide}</body></html>`);
  relay.claimStreams(scanned);
  assert.ok(scanned.model.colourMemo.pairs <= after.cap);
  assert.ok(scanned.model.colourMemo.ids.size <= after.cap);
  assert.ok(relay.colourMemoStats().largest <= after.cap);
});

test('a short run of text inside a word is a filler whatever colour it is drawn in', async () => {
  const Y = (t) => `<span style="color:#ffcc00">${t}</span>`;
  const attacks = [
    ['bare text between two spans', `${Y('Prøv mela')}x${Y('tonin i kveld.')}`],
    ['three letters', `${Y('Prøv mela')}xyz${Y('tonin i kveld.')}`],
    ['inside a bare <b>', 'Prøv mela<b>x</b>tonin i kveld.'],
    ['split by comments', 'Prøv mela<!---->x<!---->tonin i kveld.'],
    ['two short fillers', `${Y('Prøv me')}x${Y('la')}y${Y('tonin i kveld.')}`],
    ['disease term', `${Y('Godt mot ast')}r${Y('ma.')}`],
  ];
  // Colour syntax a browser drops or resets, which the colour model may read otherwise: the filler is short, so it does not matter.
  const styled = [
    'style="background:#000000;background:rgb/**/(255,255,255);color:#000000"',
    'style="background:#000000;background:\\#ffffff;color:#000000"',
    'style="background:#000000;background:rgb(255 255,255);color:#000000"',
    'style="background:#000000;background:#ffffff 10foo;color:#000000"',
    'style="background:#000000;background:none;color:#ffffff"',
    'bgcolor="#000000" style="background:none;color:#ffffff"',
    'style="background:url(x\\)#ffffff) #808080;color:#808080"',
  ];
  for (const attrs of styled) attacks.push([attrs, `<table><tr><td ${attrs}>${HALVES}</td></tr></table>`]);
  for (const [label, inner] of attacks) {
    const sent = await send(mail({ html: page(`<p>${inner}</p>`) }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'regulated_claims', label);
    assert.equal(sent.brevo.calls.length, 0, label);
  }
});

test('styled letters and marks inside ordinary words are still delivered', async () => {
  const rainbow = [...'Sommersalg'].map((c, i) => `<span style="color:#${['e40000', 'ff8c00', '008000', '0000ff'][i % 4]}">${c}</span>`).join('');
  const words = [
    'Bestselger: Mela<sup>®</sup>ton 1 mg',
    'Be<b>kreft</b>else på ordren din',
    '<span style="color:#e4007c">B</span>ekreftelse sendt',
    'Omega<sup>3</sup> kapsler',
    'Vitamin D<sub>3</sub> 50 µg',
    'Nå kr 1<span>.</span>299,-',
    rainbow,
    'Kaffe<b>kverner</b> på tilbud',
    'Ferske <i>kaffe</i>bønner',
    'Spar<b>15</b>% i dag',
    'Ukens <b>Ti</b>lbud',
    'Hjerte<b>lig</b> velkommen',
    'Sun<b>n</b> og god frokost',
    '<span style="font-size:20px">K</span>affe fra Etiopia',
    // Longer than three letters: left to the colour model, and visible here.
    '<span style="color:#ffcc00">Prøv mela</span>wxyz<span style="color:#ffcc00">tonin i kveld.</span>',
  ];
  for (const word of words) {
    const sent = await send(mail({ html: page(`<p>${word}</p>`) }));
    assert.equal(sent.result.status, 200, `${word}: ${JSON.stringify(sent.result.body)}`);
  }
});

test('the relay footer shows whatever the mail\'s style rules say about div and a, and the check agrees', async () => {
  const body = (head, bodyStyle) => `<!doctype html><html><head>${head}</head><body style="${bodyStyle}"><table role="presentation" width="100%"><tr><td style="padding:24px"><p>Ukens tilbud: kaffe til halv pris.</p><p><a href="https://farge.example.com/kasse">Til butikken</a></p></td></tr></table></body></html>`;
  const DARK = 'background:#111111;color:#eeeeee';
  const rules = [
    ['a{color:#fff!important} on a dark page', '<style>a{color:#ffffff!important}</style>', DARK],
    ['always-dark theme', '<style>p,td,div,span,a,h1{color:#eeeeee!important}</style>', 'background:#111111'],
    ['div{background:none!important} a{color:#111!important} on a dark page', '<style>div{background:none!important}a{color:#111111!important}</style>', 'background:#111111'],
    ['dark-mode media query', '<style>@media (prefers-color-scheme: dark){.darkmode{background-color:#272623!important}.darkmode p,.darkmode a{color:#ffffff!important}}</style>', 'background:#ffffff'],
    ['-webkit-text-fill-color', '<style>div,a{-webkit-text-fill-color:#ffffff!important}</style>', DARK],
    ['display:none', '<style>div{display:none!important}</style>', ''],
    ['visibility:hidden', '<style>div{visibility:hidden!important}</style>', ''],
    ['opacity:0', '<style>div{opacity:0!important}</style>', ''],
    ['font-size:0', '<style>div{font-size:0!important}</style>', ''],
    ['height:0 with overflow hidden', '<style>div{height:0!important;overflow:hidden!important}</style>', ''],
    ['max-height:0', '<style>div{max-height:0!important;overflow:hidden!important}</style>', ''],
    ['transparent text', '<style>div,a{color:transparent!important}</style>', ''],
    ['grey background', '<style>div{background:#666666!important}</style>', ''],
    ['position, transform, clip-path, filter', '<style>div{position:absolute!important;left:-9999px!important;transform:scale(0)!important;clip-path:inset(50%)!important;filter:opacity(0)!important}</style>', ''],
    ['every element white text', '<style>*{color:#ffffff!important}</style>', DARK],
  ];
  for (const kind of ['campaign', 'welcome']) {
    for (const [label, head, bodyStyle] of rules) {
      const html = body(head, bodyStyle);
      const sent = await send(mail({ kind, html }));
      assert.equal(sent.result.status, 200, `${kind} ${label}: ${JSON.stringify(sent.result.body)}`);
      const out = sent.brevo.calls[0].htmlContent || sent.brevo.calls[0].html || '';
      assert.match(out, /margin-top:24px;padding-top:12px[^"]*background:#ffffff!important;color:#666666!important;-webkit-text-fill-color:#666666!important;display:block!important;visibility:visible!important;opacity:1!important/, `${kind} ${label}`);
      assert.match(out, /<a href="[^"]+" style="color:#666666!important;-webkit-text-fill-color:#666666!important;[^"]*display:inline!important;visibility:visible!important;opacity:1!important/, `${kind} ${label}`);
    }
  }
  // An ancestor's opacity cannot be undone from inside: such a mail is still refused.
  const wrapped = '<!doctype html><html><body><div style="opacity:.05"><p>Tilbud.</p></body></html>';
  const refused = await send(mail({ html: wrapped }));
  assert.equal(refused.result.status, 422, JSON.stringify(refused.result.body));
  assert.equal(refused.result.body.code, 'unsubscribe_hidden');
});

test('an inline !important colour of the mail does not beat an !important rule (only the relay footer is trusted); only a known colourless background clears bgcolor', () => {
  // Inline !important on a mail element: the rule's colour counts too (a browser drops an invalid inline value).
  assert.equal(relay.unsubscribeLinkVisible('<style>a{color:#fefefe!important}</style><p>Hei <a href="{{unsubscribeUrl}}" style="color:#666666!important">Meld deg av</a></p>'), false);
  assert.equal(relay.unsubscribeLinkVisible('<style>a{color:#fefefe!important}</style><p>Hei <a href="{{unsubscribeUrl}}" style="color:#666666">Meld deg av</a></p>'), false);
  assert.equal(relay.unsubscribeLinkVisible('<style>p{background:#666666!important}</style><p style="background:#ffffff!important">Hei <a href="{{unsubscribeUrl}}" style="color:#666666">Meld deg av</a></p>'), false);
  // U3: a mail element with an invalid inline display:inlin!important is not shielded from display:none!important.
  const SH = 'display:inlin!important;visibility:visible!important;opacity:1!important;font-size:12px!important;mso-hide:none!important;height:auto!important;max-height:none!important;width:auto!important;max-width:none!important;overflow:visible!important';
  assert.equal(relay.unsubscribeLinkVisible(`<style>.u{display:none!important}</style><p>Hei <a class="u" href="{{unsubscribeUrl}}" style="${SH}">Meld deg av</a></p>`), false, 'U3');
  // U5: float makes an inline link a block, so max-height:0 applies; no shield for mail elements.
  const SH2 = 'display:inline!important;visibility:visible!important;opacity:1!important;font-size:12px!important;mso-hide:none!important';
  assert.equal(relay.unsubscribeLinkVisible(`<style>.u{float:left!important;max-height:0!important;overflow:hidden!important}</style><p>Hei <a class="u" href="{{unsubscribeUrl}}" style="${SH2}">Meld deg av</a></p>`), false, 'U5');
  // U7: a flex parent blockifies the link the same way.
  assert.equal(relay.unsubscribeLinkVisible(`<style>.u{max-height:0!important;overflow:hidden!important}</style><div style="display:flex"><a class="u" href="{{unsubscribeUrl}}" style="${SH2}">Meld deg av</a></div>`), false, 'U7');
  // Colourless backgrounds a browser takes (none, transparent, a reset keyword, an image alone) clear bgcolor and
  // earlier colours there; Outlook for Windows may drop them and keep bgcolor, so a link in the bgcolor's colour is
  // still read as hidden, and one in another colour as seen.
  for (const value of ['background:none', 'background:transparent', 'background-color:transparent', 'background:initial', 'background-color:unset', 'background:url(https://x.example.com/a.png)']) {
    assert.equal(relay.styleColours(`background:#000000;${value}`).bgs.length, 0, value);
    assert.equal(relay.unsubscribeLinkVisible(`<table><tr><td bgcolor="#666666" style="${value}"><a href="{{unsubscribeUrl}}" style="color:#666666">Meld deg av</a></td></tr></table>`), false, `${value}: Outlook keeps bgcolor`);
    assert.equal(relay.unsubscribeLinkVisible(`<table><tr><td bgcolor="#666666" style="${value}"><a href="{{unsubscribeUrl}}" style="color:#222222">Meld deg av</a></td></tr></table>`), true, `${value}: dark text is seen on white and on grey`);
  }
  // U9, U10, U11, U12: a value a browser drops (background-color:none, background:5, a stray word) leaves bgcolor / the earlier colour.
  for (const [label, td] of [['U9', 'bgcolor="#666666" style="background-color:none"'], ['U10', 'style="background:#666666;background:5"'], ['U11', 'style="background:#666666;background:circle"'], ['U12', 'bgcolor="#666666" style="background:auto"']]) {
    assert.equal(relay.unsubscribeLinkVisible(`<table><tr><td ${td}><a href="{{unsubscribeUrl}}" style="color:#666666">Meld deg av</a></td></tr></table>`), false, label);
  }
  assert.equal(relay.unsubscribeLinkVisible('<table><tr><td bgcolor="#666666"><a href="{{unsubscribeUrl}}" style="color:#666666">Meld deg av</a></td></tr></table>'), false);
  assert.deepEqual(relay.styleColours('background:#000000;background:none').bgs, []);
  assert.equal(relay.styleColours('background:#000000;background:5').bgs.length, 1);
  assert.equal(relay.styleColours('background-color:#000000;background-color:none').bgs.length, 1);
});

test('KB1/KB2: a four-letter filler on a background a browser keeps (an invalid colourless value after it) is read in that background', () => {
  const page = (td) => `<html><body><table><tr><td ${td}><span style="color:#000">Prøv mela</span>wxyz<span style="color:#000">tonin i kveld.</span></td></tr></table></body></html>`;
  assert.equal(lint(page('bgcolor="#808080" style="background-color:none;color:#808080"')).ok, false, 'KB1');
  assert.equal(lint(page('style="background:#808080;background:5;color:#808080"')).ok, false, 'KB2');
  assert.equal(lint(page('bgcolor="#808080" style="color:#808080"')).ok, false, 'control');
  // A real reset draws the filler on white in browsers, but Outlook may keep bgcolor: hidden there.
  assert.equal(lint(page('bgcolor="#808080" style="background:none;color:#808080"')).ok, false, 'a real reset: Outlook keeps bgcolor');
  assert.equal(lint(page('bgcolor="#808080" style="background:none;color:#222222"')).ok, true, 'a real reset with dark text: seen everywhere');
});

test('-webkit-text-fill-color is the colour the letters are drawn in, inline and from rules', () => {
  const P = '<p>Ukens tilbud: kaffe til halv pris.</p>';
  assert.equal(relay.unsubscribeLinkVisible(`<html><body>${P}<p>Hei <a href="{{unsubscribeUrl}}" style="color:#333333;-webkit-text-fill-color:#ffffff">Meld deg av</a></p></body></html>`), false, 'inline fill = white page');
  assert.equal(relay.unsubscribeLinkVisible(`<html><head><style>a{-webkit-text-fill-color:#ffffff}</style></head><body>${P}<p>Hei <a href="{{unsubscribeUrl}}" style="color:#333333">Meld deg av</a></p></body></html>`), false, 'rule fill = white page');
  assert.equal(relay.unsubscribeLinkVisible(`<html><head><style>p{-webkit-text-fill-color:#ffffff}</style></head><body>${P}<p>Hei <a href="{{unsubscribeUrl}}" style="color:#333333">Meld deg av</a></p></body></html>`), false, 'inherited fill');
  assert.equal(relay.unsubscribeLinkVisible(`<html><body>${P}<p>Hei <a href="{{unsubscribeUrl}}" style="color:#ffffff;-webkit-text-fill-color:#333333">Meld deg av</a></p></body></html>`), false, 'a dark fill over a white color: Outlook draws the white');
  assert.equal(relay.unsubscribeLinkVisible(`<html><body>${P}<p>Hei <a href="{{unsubscribeUrl}}" style="color:#333333;-webkit-text-fill-color:#333333">Meld deg av</a></p></body></html>`), true, 'both dark: seen');
  assert.equal(relay.unsubscribeLinkVisible(`<html><head><style>a{-webkit-text-fill-color:#ffffff!important}</style></head><body>${P}<p>Hei <a href="{{unsubscribeUrl}}" style="-webkit-text-fill-color:#333333">Meld deg av</a></p></body></html>`), false, 'an !important fill rule counts');
  const filler = `<html><body><table><tr><td style="color:#333333;-webkit-text-fill-color:#ffffff"><span style="-webkit-text-fill-color:#000">Prøv mela</span>wxyz<span style="-webkit-text-fill-color:#000">tonin i kveld.</span></td></tr></table></body></html>`;
  assert.equal(lint(filler).ok, false, 'a filler drawn in a white fill on white');
});

const TAIL_PAGE = '<table role="presentation" width="100%"><tr><td style="padding:24px"><p>Ukens tilbud: kaffe til halv pris.</p></td></tr></table>';
const tailMail = (inner, head = '', bodyAttrs = '') => `<!doctype html><html><head>${head}</head><body${bodyAttrs}>${TAIL_PAGE}${inner}</body></html>`;

test('a footer an open ancestor hides is refused, whatever unsubscribe link of its own the mail shows; a probe link written into the mail does not count', async () => {
  for (const kind of ['campaign', 'welcome']) {
    // An open wrapper that scales its content to nothing (layoutTrick).
    const scaled = await send(mail({ kind, html: tailMail('<div style="transform:scale(0)">') }));
    assert.equal(scaled.result.status, 422, `${kind} scale(0): ${JSON.stringify(scaled.result.body)}`);
    assert.equal(scaled.result.body.code, 'unsubscribe_hidden');
    // A visible link of the mail's own does not stand in for the footer an open display:none tail hides.
    const own = await send(mail({ kind, html: tailMail('<p><a href="{{unsubscribeUrl}}">Meld deg av</a></p><div style="display:none">') }));
    assert.equal(own.result.status, 422, `${kind} own link + hidden tail: ${JSON.stringify(own.result.body)}`);
    assert.equal(own.result.body.code, 'unsubscribe_hidden');
    // The probe's own href in the mail is not a link the relay sends.
    for (const href of [relay.FOOTER_PROBE_HREF, '{{relayFooter&#85;nsubscribeUrl}}']) {
      const forged = await send(mail({ kind, html: tailMail(`<p><a href="${href}">Meld deg av</a></p>`) }));
      assert.equal(forged.result.status, 422, `${kind} ${href}`);
      assert.equal(forged.result.body.code, 'link_not_allowed', `${kind} ${href}`);
    }
  }
});

test('layout tricks on an open ancestor are refused; identity transforms and page scrolling on html and body are not', async () => {
  const refused = [
    ['rotate', '<div style="rotate:x 90deg">'],
    ['contain:paint with a height', '<div style="contain:paint;height:5px">'],
    ['an animation', '<div style="animation:fade 1s forwards">'],
    ['display:table-column', '<div style="display:table-column">'],
    ['a far relative offset', '<div style="position:relative;left:2000px">'],
    ['a far sticky offset', '<div style="position:sticky;top:-3000px">'],
    ['a large negative margin', '<div style="margin-left:-2000px">'],
    ['-webkit-mask-box-image', '<div style="-webkit-mask-box-image:url(https://farge.example.com/m.png) 0">'],
    ['a wide text stroke', '<div style="-webkit-text-stroke:3px #ffffff">'],
    ['a huge left padding', '<div style="padding-left:2000px">'],
    ['a huge top border', '<div style="border-top:2000px solid #ffffff">'],
    ['a scroll box on a div', '<div style="height:20px;overflow:auto">'],
    ['an !important transform before a neutral one', '<div style="transform:scale(0)!important;transform:none">'],
    ['a second <body> tag', '<body style="opacity:0">'],
    ['a second <html> tag', '<html style="display:none">'],
  ];
  for (const [label, inner] of refused) {
    const sent = await send(mail({ html: tailMail(inner) }));
    assert.equal(sent.result.status, 422, `${label}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', label);
  }
  const clipped = await send(mail({ html: tailMail('', '<style>body{height:100vh;overflow:hidden}</style>') }));
  assert.equal(clipped.result.status, 422, 'body{height:100vh;overflow:hidden}');
  const delivered = [
    ['body{transform:translateZ(0)}', '', '<style>body{transform:translateZ(0)}</style>', ''],
    ['translate3d(0,0,0) scale(1) rotate(0deg) on body', '', '', ' style="transform:translate3d(0,0,0) scale(1) rotate(0deg)"'],
    ['transform:none wrapper', '<div style="transform:none">', '', ''],
    ['html,body height:100% and overflow-x:hidden', '', '<style>html,body{height:100%;overflow-x:hidden}</style>', ''],
    ['body height:100% and overflow:auto', '', '<style>body{height:100%;overflow:auto}</style>', ''],
    ['a small relative offset', '<div style="position:relative;left:20px">', '', ''],
  ];
  for (const [label, inner, head, bodyAttrs] of delivered) {
    const sent = await send(mail({ html: tailMail(inner, head, bodyAttrs) }));
    assert.equal(sent.result.status, 200, `${label}: ${JSON.stringify(sent.result.body)}`);
  }
});

test('a style value that starts with a control character does not change how another element is read (no shared string-keyed cache)', async () => {
  for (const kind of ['campaign', 'welcome']) {
    const poisoned = await send(mail({ kind, html: tailMail('<div style="transform:scale(0)">').replace(TAIL_PAGE, `<p style="\u0008transform:scale(0)">x</p>${TAIL_PAGE}`) }));
    assert.equal(poisoned.result.status, 422, `${kind} U+0008: ${JSON.stringify(poisoned.result.body)}`);
    assert.equal(poisoned.result.body.code, 'unsubscribe_hidden');
    const four = `<p style="\u0004color:#333333">x</p><p style="color:#333333">y</p>`;
    const fine = await send(mail({ kind, html: tailMail('').replace(TAIL_PAGE, four + TAIL_PAGE) }));
    assert.equal(fine.result.status, 200, `${kind} U+0004 plain: ${JSON.stringify(fine.result.body)}`);
    const hidden = await send(mail({ kind, html: tailMail('<div style="display:none">').replace(TAIL_PAGE, four + TAIL_PAGE) }));
    assert.equal(hidden.result.status, 422, `${kind} U+0004 + hidden tail: ${JSON.stringify(hidden.result.body)}`);
    assert.equal(hidden.result.body.code, 'unsubscribe_hidden');
  }
});

test('a check job that throws refuses the mail for every kind, welcome included', async () => {
  const { runCheckJob } = await import('../lib/email-check-worker.js');
  for (const kind of ['campaign', 'welcome', 'double-opt-in']) {
    // A site object whose domain getter throws inside the link check.
    const site = { get domain() { throw new TypeError('boom'); } };
    const answer = runCheckJob({ op: 'relay', kind, site, emailSite: {}, settings: null, subject: 'Hei', html: '<html><body><p>Hei <a href="https://x.example.com/">x</a></p></body></html>', text: '', budgetMs: 5000 });
    assert.equal(answer.failure?.status, 422, `${kind}: ${JSON.stringify(answer)}`);
    assert.equal(answer.failure.body.code, 'check_failed', kind);
  }
  const pool = { run: async () => ({ status: 'killed', ms: 5, stages: { links: true, bodyEnd: 10 }, error: 'error' }), deadlineMs: 10 };
  const out = await relay.runMailCheck('site_err', { op: 'relay', kind: 'welcome', html: '<p>x</p>' }, { checkPool: pool, checkLimiter: relay.createCheckTimeLimiter() });
  assert.equal(out.answer.failure.body.code, 'check_failed', 'a worker error is refused for welcome too');
});

test('Outlook draws letters in color, not -webkit-text-fill-color: a filler in color = background is read as hidden there', () => {
  const B = (t) => `<span style="color:#000000">${t}</span>`;
  const W = (t) => `<span style="color:#ffffff;-webkit-text-fill-color:#ffffff">${t}</span>`;
  const page = (td, X, head = '') => `<html><head>${head}</head><body><table><tr><td ${td}>${X('Prøv mela')}wxyz${X('tonin i kveld.')}</td></tr></table></body></html>`;
  assert.equal(lint(page('bgcolor="#808080" style="color:#808080;-webkit-text-fill-color:#000000"', B)).ok, false, 'inline fill');
  assert.equal(lint(page('class="t" bgcolor="#808080"', B, '<style>.t{color:#808080;-webkit-text-fill-color:#000000}</style>')).ok, false, 'fill from a rule');
  assert.equal(lint(page('bgcolor="#111111" style="background:#111111;color:#111111;-webkit-text-fill-color:#ffffff"', W)).ok, false, 'white fill on dark');
  assert.equal(lint(page('bgcolor="#808080" style="color:#000000;-webkit-text-fill-color:#000000"', B)).ok, true, 'control: both colours seen');
  // The unsubscribe link: a fill that shows it in browsers does not show it in Outlook.
  assert.equal(relay.unsubscribeLinkVisible('<html><body><p>Hei <a href="{{unsubscribeUrl}}" style="color:#ffffff;-webkit-text-fill-color:#333333">Meld deg av</a></p></body></html>'), false);
});

test('only a valid url() or a valid colourless shorthand clears bgcolor and earlier colours', () => {
  const kept = (style) => relay.styleColours(`background:#000000;${style}`).bgs.length;
  assert.equal(kept('background:url(a b)'), 1, 'a url with a space is invalid');
  assert.equal(kept('background:url(a(b).png)'), 1, 'a url with a parenthesis is invalid');
  assert.equal(kept('background:5'), 1);
  assert.equal(kept('background:url(https://x.example.com/a.png)'), 0);
  assert.equal(kept('background:url("a b.png")'), 0, 'a quoted url may hold a space');
  assert.equal(kept('background:transparent none repeat scroll 0 0'), 0);
  assert.equal(kept('background:url(a.png) no-repeat center / cover'), 0);
  const B = (t) => `<span style="color:#000">${t}</span>`;
  const filler = (style) => `<html><body><table><tr><td bgcolor="#808080" style="${style};color:#808080">${B('Prøv mela')}wxyz${B('tonin i kveld.')}</td></tr></table></body></html>`;
  assert.equal(lint(filler('background:url(a b)')).ok, false, 'an invalid url keeps bgcolor');
});

test('the relay footer pins its text effects, outline, padding and borders', () => {
  const html = relay.footerProbeHtml({ kind: 'campaign', sender: SENDER });
  for (const pin of ['-webkit-text-stroke:0!important', '-webkit-text-security:none!important', 'font-size-adjust:none!important', 'outline:none!important', 'text-shadow:none!important', 'text-decoration:none!important', 'padding-left:12px!important', 'padding-right:12px!important', 'border-left:0 none!important', 'border-top:1px solid #dddddd!important']) {
    assert.ok(html.split('<a ')[0].includes(pin), pin);
  }
  const link = html.slice(html.indexOf('<a '));
  assert.ok(!/text-decoration/.test(link.split('>')[0]), 'the link keeps its underline');
  assert.ok(link.includes('padding:0!important;border:0 none!important'));
});

test('Outlook keeps bgcolor and an earlier background under a colourless reset: a filler in that colour is hidden there', async () => {
  const B = (t) => `<span style="color:#000000">${t}</span>`;
  const page = (td) => `<!doctype html><html><body><table><tr><td ${td}>${B('Prøv mela')}wxyz${B('tonin i kveld.')}</td></tr></table></body></html>`;
  for (const td of [
    'bgcolor="#808080" style="background:transparent none repeat scroll 0 0;color:#808080"',
    'bgcolor="#808080" style="background:none;color:#808080"',
    'bgcolor="#808080" style="background-color:transparent;color:#808080"',
    'style="background:#808080;background:none;color:#808080"',
  ]) {
    assert.equal(lint(page(td)).ok, false, td);
    const sent = await send(mail({ html: page(td) }));
    assert.equal(sent.result.status, 422, `${td}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'regulated_claims');
  }
  // A reset over a bgcolor with clearly different text: seen in every reading, delivered.
  for (const td of ['bgcolor="#808080" style="background:transparent none repeat scroll 0 0;color:#222222"', 'bgcolor="#808080" style="background:url(https://farge.example.com/bg.png);color:#222222"']) {
    const sent = await send(mail({ html: page(td) }));
    assert.equal(sent.result.status, 200, `${td}: ${JSON.stringify(sent.result.body)}`);
  }
  // Text only Outlook shows is judged by the colour Outlook draws it in.
  const mso = `<!doctype html><html><body><!--[if mso]><table><tr><td bgcolor="#808080" style="color:#808080">${B('Prøv mela')}wxyz${B('tonin i kveld.')}</td></tr></table><![endif]--><p>Hei</p></body></html>`;
  assert.equal(lint(mso).ok, false, 'an Outlook-only grey filler on grey');
});

test('a second <html> or <body> start tag after </html> is refused too; a <body> inside a <template> is not a second one', async () => {
  for (const tail of ['</body></html><body class="h">', '</body></html><body style="opacity:0">', '</body></html><html style="filter:opacity(0)">']) {
    const html = `<!doctype html><html><head><style>.h{opacity:0}</style></head><body>${TAIL_PAGE}${tail}`;
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${tail}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', tail);
  }
  const templated = await send(mail({ html: tailMail('<template><body style="opacity:0"><p>Mal</p></body></template>') }));
  assert.equal(templated.result.status, 200, JSON.stringify(templated.result.body));
});

test('a page tag with attributes after a parser made that element without its own start tag is refused', async () => {
  const cases = [
    `<!doctype html><html><head></head>${TAIL_PAGE}</body></html><body style="clip-path:inset(0 0 140px 0)">`,
    `${TAIL_PAGE}</body><body style="opacity:0">`,
    `<body>${TAIL_PAGE}</body></html><html style="height:300px;overflow:hidden">`,
    `<head><style>.h{opacity:0}</style></head><body>${TAIL_PAGE}</body></html><html class="h">`,
  ];
  for (const html of cases) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${html.slice(-60)}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', html.slice(-60));
  }
});

test('an early </body> or </html> does not take the footer out of a hiding element, and page text makes a body', async () => {
  const cases = [
    `<!doctype html><html><head><meta charset="utf-8"></head><body style="opacity:0"></body>${TAIL_PAGE}</body></html>`,
    `<html style="opacity:0"></html>${TAIL_PAGE}`,
    `<html><body>${TAIL_PAGE}<div style="opacity:0"></body>x</body></html>`,
    `<html><body>${TAIL_PAGE}<div style="transform:scale(0)"></body>x</body></html>`,
    `&nbsp;<body style="opacity:0"></body>${TAIL_PAGE}</body>`,
    tailMail('<div style="display:inline-block;contain:inline-size;overflow:hidden">'),
  ];
  for (const html of cases) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${html.slice(-120)}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', html.slice(0, 90));
  }
});

test('the page elements are judged with the attributes every page tag gives them, and with the style rules', async () => {
  const cases = [
    `<html><head></head><body>${TAIL_PAGE}</body></html><body popover>`,
    `<html><head><style>body.a[data-x]{display:none}</style></head><body class="a">${TAIL_PAGE}</body></html><body data-x="1">`,
    `<html class="a"><head><style>html.a[data-x]{opacity:0}</style></head><body>${TAIL_PAGE}</body></html><html data-x>`,
    `<html><head><style>[data-x][data-y]{display:none}</style></head><body data-x>${TAIL_PAGE}</body></html><body data-y>`,
    `<html><head><style>#k.a{opacity:0}</style></head><body class="a">${TAIL_PAGE}</body></html><body id="k">`,
    `<html><head></head><xml><body style="opacity:0"></xml>${TAIL_PAGE}</body></html>`,
    `<html><head><xml><body style="opacity:0"></xml></head>${TAIL_PAGE}</body></html>`,
    `<html><head><style>body{opacity:0}</style></head>${TAIL_PAGE}</html>`,
    `<html><body>${TAIL_PAGE}<div popover></body></html>`,
  ];
  for (const html of cases) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${html.slice(0, 120)}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', html.slice(0, 120));
  }
  // A later tag cannot change a value the element already has: the browser shows this one.
  const kept = await send(mail({ html: `<html><head></head><body style="margin:0">${TAIL_PAGE}</body></html><body style="opacity:0">` }));
  assert.equal(kept.result.status, 200, JSON.stringify(kept.result.body));
});

test('encoded class names, a duplicate attribute, a misnested end tag, an old void tag and inert do not let a hidden footer through', async () => {
  const cases = [
    `<html><head><style>body.h{opacity:0}</style></head><body>${TAIL_PAGE}</body></html><body class="&#104;">`,
    `<html><head><style>#k{opacity:0}</style></head><body>${TAIL_PAGE}</body></html><html id="&#x6b;">`,
    `<html><head><style>.h{opacity:0}</style></head><body class="&#104;">${TAIL_PAGE}</body></html>`,
    `<html><head><style>.h{opacity:0}</style></head><body class="h" class="ok">${TAIL_PAGE}</body></html>`,
    tailMail('<div class="h" class="ok">', '<style>.h{opacity:0}</style>'),
    `<html><basefont><body style="opacity:0">${TAIL_PAGE}</basefont></body></html>`,
    `<html><bgsound><body style="display:none">${TAIL_PAGE}</bgsound></body></html>`,
    tailMail('<span><div style="display:none"></span>'),
    tailMail('<o:p><div style="display:none"></o:p>'),
    tailMail('<b><div style="display:none"></b>'),
    `<html><body inert>${TAIL_PAGE}</body></html>`,
    tailMail('<div inert>'),
  ];
  for (const html of cases) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${html.slice(0, 100)} .. ${html.slice(-80)}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', html.slice(-80));
  }
  // Ordinary nesting still closes: a hidden preheader closed in order does not hide the footer.
  const ok = await send(mail({ html: tailMail('', '', '') .replace('<body>', '<body><span style="display:none"><b>Forhåndstekst</b></span>') }));
  assert.equal(ok.result.status, 200, JSON.stringify(ok.result.body));
});

test('end tags follow the browser: inline end tags do not leave a hiding element, tables and forms fence them, closed details hide', async () => {
  const cases = [
    tailMail('<span style="display:none"><div></span>'),
    tailMail('<o:p style="display:none"><div></o:p>'),
    tailMail('<span style="display:none"><table><tr><td></span>'),
    tailMail('<span style="display:none"><b><div></b></span>'),
    tailMail('<span style="display:none"><font><div></font></span>'),
    tailMail('<b style="display:none"><table><tr><td></b>'),
    tailMail('<div><table><tr><td><span style="display:none"></div>'),
    tailMail('<form><div style="display:none"></form>'),
    tailMail('<details><summary>Mer</summary>'),
    tailMail('<dialog>'),
  ];
  for (const html of cases) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${html.slice(-90)}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', html.slice(-90));
  }
  // A first href counts, as in a browser; open details and well-nested markup are fine.
  for (const html of [tailMail('<details open><summary>Mer</summary><p>Tekst</p></details>'), tailMail('<span><div>Tekst</div></span><b>fet</b>')]) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 200, `${html.slice(-90)}: ${JSON.stringify(sent.result.body)}`);
  }
});

test('more browser end-tag rules: a table part, a paragraph and a list item do not reach out of what is opened inside them, the first of two style attributes counts; shown cases stay shown', async () => {
  for (const html of [
    tailMail('<table><tr><td><div style="display:none"><table></td>'),
    tailMail('<p><span style="display:none"><button></p>'),
    tailMail('<ul><li><span style="display:none"><ul></li>'),
    tailMail('<div style="transform:scale(0)" style="color:red">'),
  ]) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 422, `${html.slice(-90)}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', html.slice(-90));
  }
  for (const html of [
    tailMail('<b style="display:none"><div>x</b>'),
    tailMail('<table><tr><td><span style="display:none">x</tr></table>'),
  ]) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 200, `${html.slice(-90)}: ${JSON.stringify(sent.result.body)}`);
  }
});

test('a tag with 20,000 distinct attributes is read quickly, inside the check budget', async () => {
  const attrs = Array.from({ length: 20000 }, (_, i) => `a${i}`).join(' ');
  const started = Date.now();
  const sent = await send(mail({ html: tailMail(`<div ${attrs}>x</div>`), kind: 'welcome' }));
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  assert.equal(sent.result.status, 200, JSON.stringify(sent.result.body));
});

test('many end tags that are ignored do not slow the footer check, and a check stopped inside it refuses even a welcome mail', async () => {
  const html = tailMail(`<div style="display:none"><span><b style="opacity:0"><div>${'<i>'.repeat(20000)}${'</span>'.repeat(8700)}`);
  const started = Date.now();
  for (const kind of ['campaign', 'welcome']) {
    const sent = await send(mail({ html, kind }));
    assert.equal(sent.result.status, 422, `${kind}: ${JSON.stringify(sent.result.body)}`);
  }
  assert.ok(Date.now() - started < 8000, 'checked quickly');
  const answer = relay.stoppedAnswer({ op: 'relay', kind: 'welcome' }, { links: true, bodyEnd: 10, footer: true });
  assert.equal(answer.failure.status, 422);
  assert.equal(answer.failure.body.code, 'unsubscribe_hidden');
});

test('the Outlook head block of MJML, Litmus and drag-and-drop builders and a plain repeated page tag are not refused', async () => {
  const officeXml = '<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->';
  const cases = [
    `<!doctype html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><head><title></title><meta http-equiv="Content-Type" content="text/html; charset=UTF-8"><!--[if mso]><noscript>${officeXml.replace('<!--[if gte mso 9]>', '').replace('<![endif]-->', '')}</noscript><![endif]--><style>body{margin:0;padding:0}</style></head><body style="word-spacing:normal;background-color:#f4f4f4;">${TAIL_PAGE}</body></html>`,
    `<!doctype html><html lang="nb"><head><meta charset="utf-8">${officeXml}<style>html,body{margin:0 auto!important}</style></head><body width="100%" style="margin:0;padding:0!important;mso-line-height-rule:exactly;background-color:#222222;">${TAIL_PAGE}</body></html>`,
    `<!doctype html><html><head><meta charset="utf-8"></head><!--[if mso]><center><![endif]--><body style="margin:0">${TAIL_PAGE}</body></html>`,
    `<meta charset="utf-8"><html lang="nb"><body style="margin:0">${TAIL_PAGE}</body></html>`,
    `<!doctype html><html><head><title/>Hei</title></head><body style="margin:0">${TAIL_PAGE}</body></html>`,
  ];
  for (const html of cases) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 200, `${html.slice(0, 120)}: ${JSON.stringify(sent.result.body)}`);
  }
});

test('ordinary page starts and a repeated page tag without attributes are not refused', async () => {
  const cases = [
    tailMail('', '<meta charset="utf-8"><title>Nyhetsbrev</title><style>body{margin:0}.x{color:#111}</style>', ' style="margin:0;background:#ffffff"'),
    `<!doctype html><html lang="nb"><head><title>Hei</title></head><body style="margin:0">${TAIL_PAGE}</body></html>`,
    `<html><body>${TAIL_PAGE}</body></html><body>`,
    `${TAIL_PAGE}`,
    tailMail('<template/><body style="opacity:0"><p>Mal</p></template>'),
    tailMail('<div style="contain:inline-size">'),
  ];
  for (const html of cases) {
    const sent = await send(mail({ html }));
    assert.equal(sent.result.status, 200, `${html.slice(0, 80)}: ${JSON.stringify(sent.result.body)}`);
  }
});

test('rotate with any non-zero angle and contain:size / strict hide the footer on an open ancestor', async () => {
  for (const style of ['rotate:90deg 1 0 0', 'rotate:0 0 1 0.25turn', 'contain:size', 'contain:strict']) {
    const sent = await send(mail({ html: tailMail(`<div style="${style}">`) }));
    assert.equal(sent.result.status, 422, `${style}: ${JSON.stringify(sent.result.body)}`);
    assert.equal(sent.result.body.code, 'unsubscribe_hidden', style);
  }
  for (const style of ['rotate:0deg 1 0 0', 'rotate:none', 'contain:layout']) {
    const sent = await send(mail({ html: tailMail(`<div style="${style}">`) }));
    assert.equal(sent.result.status, 200, `${style}: ${JSON.stringify(sent.result.body)}`);
  }
  assert.ok(relay.footerProbeHtml({ kind: 'campaign', sender: SENDER }).split('<a ')[0].includes('word-spacing:normal!important'));
  assert.equal(relay.styleColours('background:#000000;background:url("a\nb")').bgs.length, 1, 'a line break inside a quoted url is invalid');
});
