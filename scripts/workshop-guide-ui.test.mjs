// Workshop guide UI: the shared script aside, the sales meeting script, and the admin panel header.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-workshop-guide-ui-'));
process.env.APP_DATA_DIR = dataDir;
process.env.HUB_SAFE_MODE = '1';

const loc = {
  hostname: 'hub.example',
  protocol: 'https:',
  pathname: '/admin',
  href: 'https://hub.example/admin',
  search: '',
};
if (!globalThis.location) globalThis.location = loc;
if (!globalThis.window) globalThis.window = globalThis;
if (!globalThis.localStorage) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    clear: () => store.clear(),
  };
}
globalThis.localStorage.setItem('adminToken', 'test-token');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

class HTMLElement {}
class Element {}
class Node {}
class HTMLIFrameElement extends HTMLElement {}
const documentStub = {
  createElement(name) { return makeEl(name); },
  createElementNS(_ns, name) { return makeEl(name); },
  createTextNode(text) {
    return { nodeType: 3, nodeName: '#text', nodeValue: String(text), textContent: String(text), ownerDocument: documentStub };
  },
  createComment(text) {
    return { nodeType: 8, nodeValue: String(text), textContent: String(text), ownerDocument: documentStub };
  },
  addEventListener() {},
  removeEventListener() {},
  body: null,
  documentElement: null,
  head: null,
  activeElement: null,
  nodeType: 9,
  hidden: false,
};
function makeEl(name) {
  const node = {
    nodeName: String(name).toUpperCase(),
    nodeType: 1,
    tagName: String(name).toUpperCase(),
    childNodes: [],
    children: [],
    attributes: {},
    style: {},
    parentNode: null,
    ownerDocument: documentStub,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(child) {
      child.parentNode = node;
      node.childNodes.push(child);
      if (child.nodeType === 1) node.children.push(child);
      return child;
    },
    removeChild(child) {
      node.childNodes = node.childNodes.filter((item) => item !== child);
      node.children = node.children.filter((item) => item !== child);
      return child;
    },
    insertBefore(child, before) {
      child.parentNode = node;
      const index = node.childNodes.indexOf(before);
      if (index < 0) node.childNodes.push(child);
      else node.childNodes.splice(index, 0, child);
      if (child.nodeType === 1 && !node.children.includes(child)) node.children.push(child);
      return child;
    },
    setAttribute(key, value) { node.attributes[key] = String(value); },
    removeAttribute(key) { delete node.attributes[key]; },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(node.attributes, key) ? node.attributes[key] : null; },
    hasAttribute(key) { return Object.prototype.hasOwnProperty.call(node.attributes, key); },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
    contains(other) {
      if (other === node) return true;
      return node.childNodes.some((child) => (child.contains ? child.contains(other) : false));
    },
    set textContent(value) {
      node.childNodes = [{ nodeType: 3, nodeValue: String(value), textContent: String(value) }];
    },
    get textContent() {
      return node.childNodes.map((child) => child.textContent || child.nodeValue || '').join('');
    },
  };
  return node;
}
documentStub.body = makeEl('body');
documentStub.documentElement = makeEl('html');
documentStub.head = makeEl('head');
if (!globalThis.document) globalThis.document = documentStub;
globalThis.HTMLElement = HTMLElement;
globalThis.Element = Element;
globalThis.Node = Node;
globalThis.HTMLIFrameElement = HTMLIFrameElement;

const esbuild = (await import('esbuild')).default;
const { createElement } = await import('react');
const { act } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { createRoot } = await import('react-dom/client');

const bundleDir = join(root, 'build', 'workshop-guide-ui');
mkdirSync(bundleDir, { recursive: true });
const bundleFile = join(bundleDir, 'render.mjs');
const bundled = await esbuild.build({
  stdin: {
    sourcefile: 'workshop-guide-ui-entry.tsx',
    resolveDir: root,
    loader: 'tsx',
    contents: [
      "export { MeetingScriptAside } from './app/components/MeetingScriptAside';",
      "export { MeetingNotesModal } from './app/pages/sales/MeetingNotesModal';",
      "export { WorkshopGuidePanel } from './app/pages/Admin/sections/WorkshopGuidePanel';",
    ].join('\n'),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
  external: ['react', 'react-dom', 'react-dom/server', 'react-dom/client', 'lucide-react'],
});
writeFileSync(bundleFile, bundled.outputFiles[0].text);
const ui = await import(pathToFileURL(bundleFile).href);
test.after(() => {
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

const { MeetingScriptAside, MeetingNotesModal, WorkshopGuidePanel } = ui;

const SCRIPT_TEXT = [
  '1. Bli kjent',
  'Introduksjon av oss generelt',
  'Anmeldelser og',
  'tidligere prosjekter',
  'Spør om det er en andrepart som bør være med:',
  'Er det en andrepart som du føler bør være med på beslutningsprosessen her?',
  'Hvorfor sa dere ja til et møte med oss?',
  'Hvor lenge har dere drevet bedriften, og hvorfor startet dere? Fortell litt mer.',
  'Hva er en kunde verdt for dere over en livstid?',
  'Hva er hovedproduktet deres?',
  'Har dere gjort dere noen tanker om design eller funksjonalitet? Hva er målet?',
  '2. Fremvisning',
  'Vis nettsiden (SEO-analyse hvis de allerede har en nettside) og spør:',
  'Hva synes dere?',
  'Snakk om endringer og spesifikasjoner',
  'Snakk om funksjonalitet',
  'Snakk om identitet: farger, stil og språk (har de dette?)',
  'Avklar hvilke egne seksjoner siden trenger',
  'Vis andre prosjekter og reviews',
  'Avklar tid og betaling: hvor mye tid de vil bruke, hosting, og om de vil betale over tid eller med en gang. Når vil de starte?',
  'Bekreft at media, logo, bilder og lenker blir sendt',
  '3. Pris',
  'Oppsummer samtalen (hvilken tier funksjonalitet)',
  'Oppsummer painpoints',
  'Bruker mye tid',
  'Færre kvalifiserte kunder som finner dere',
  'Mindre selvstendig markedsføring (de får e-postliste)',
  'Utsettelse av fremgang',
  'Sammenlign med andre aktører i bransjen (kvalitet og kost)',
  'Si prisen:',
  'Så en investering fra deres side, med [funksjonalitet], hadde vært [sum]. Hva synes du om dette tallet?',
  'Håndter innvendinger',
  'For dyrt',
  'Nettside koster [sum], et salg fra deg er [sum], nettside gir [antall salg]',
  'Jeg kan gjøre det selv',
  'Hvorfor er det ikke gjort før? Spare tid, få gjort det nå, vokse bedriften',
  'Må snakke med noen',
  'Vi spurte om alle beslutningstagere var på møtet, er det noe de vet om produktet som du ikke gjør?',
  'Må tenke på det',
  'Vi har akkurat bekreftet at dette passer for deg — du sa ja til X, ja til Y, ja til Z. Er det noe spesifikt du trenger å tenke på?',
  '4. Signatur',
  'mål: signert avtale',
  'Få kunde inn på signatursiden:',
  'Da har jeg sendt en liten lenke her i møtet som du kan gå inn på',
  'Klargjør veien fremover',
  'Så etter signering starter vi med en workshop hvor vi går gjennom innhold, sider og det dere ellers ønsker på nettsiden. Deretter bygger vi fortløpende.',
  'For å starte prosjektet trenger vi en signatur som lar oss sette i gang. Den dekker tjenesten deres, prisen og forventet leveringstid, og dere betaler ikke noe før prosjektet er levert.',
  'Signerer de nå: gå videre til steg 5',
  'Vil de ha tilbud på e-post: send tilbud med kontraktkopi innen 2 timer, og avtal et telefonmøte innen 48 timer for å få signaturen',
  '5. Neste steg',
  'En kollega tar workshop med kunden:',
  'Før workshopen kan dere tenke gjennom hva dere ellers ønsker på nettsiden, utover det vi allerede har snakket om. Så tar [kollega] workshop med dere.',
];

test('filled details do not repeat the summary, and staff notes keep their follow-ups', () => {
  const html = renderToStaticMarkup(createElement(MeetingScriptAside, {
    title: 'Spørsmål',
    sections: [{
      title: 'Bedrift',
      lines: [
        {
          status: 'filled', value: 'post@fiktiv.example', source: 'Kundedata', text: 'post@fiktiv.example (fra Kundedata)',
          quote: 'Vi har e-postadressen post@fiktiv.example. Er det den dere vil bruke?',
        },
        { status: 'filled', source: 'admin', text: 'Ingen (bekreftet av admin)', quote: 'Vi har notert at dere ikke ønsker noe her. Stemmer det?' },
        { status: 'open', spoken: false, dataSet: 'internal', text: 'Hvilket nummer ringer vi?', items: [{ text: 'Når på dagen svarer de best?' }] },
      ],
    }],
  }));
  assert.equal(html.split('post@fiktiv.example (fra Kundedata)').length, 2);
  assert.equal(html.split('Bekreft: post@fiktiv.example (fra Kundedata)').length, 2);
  assert.match(html, /Ingen \(bekreftet av admin\)/);
  assert.match(html, /Hvilket nummer ringer vi\?[\s\S]*Når på dagen svarer de best\?/);
});

test('MeetingScriptAside renders open, filled and conflict lines', () => {
  const html = renderToStaticMarkup(createElement(MeetingScriptAside, {
    title: 'Spørsmål',
    header: '2 felt åpne · 1 å bekrefte',
    sections: [{
      title: 'Mål og CTA',
      goal: '2 felt åpne',
      lines: [
        { text: 'Hva er målet?', status: 'open', items: [{ text: 'Hvis flere: hvilken kommer først?' }] },
        { text: 'Fra workshop har vi at hovedmålet er å besøke dere.', status: 'filled', value: 'post@example.no', source: 'workshop' },
        {
          text: 'Hva er telefonen?',
          status: 'conflict',
          candidates: [
            { value: '21000000', source: 'workshop' },
            { value: '22000000', source: 'bookersamtale' },
          ],
        },
      ],
    }],
  }));
  assert.match(html, /2 felt åpne · 1 å bekrefte/);
  assert.match(html, /Hva er målet\?/);
  assert.match(html, /Hvis flere: hvilken kommer først\?/);
  assert.match(html, /Bekreft: post@example\.no \(fra workshop\)/);
  assert.match(html, /Fra workshop har vi at hovedmålet er å besøke dere\./);
  assert.match(html, /21000000 \(workshop\)/);
  assert.match(html, /22000000 \(bookersamtale\)/);
  assert.ok(html.indexOf('21000000') < html.indexOf('22000000'));
  assert.match(html, /#FF5B00/);
});

test('staff notes stay muted and the staff box is collapsed, not a numbered stage', () => {
  const html = renderToStaticMarkup(createElement(MeetingScriptAside, {
    title: 'Workshop-guide',
    sections: [{
      title: 'Mål og CTA',
      goal: '1 felt åpne',
      lines: [
        { text: 'Hva er målet?', quote: 'Hva er målet?', status: 'open', spoken: true },
        {
          dataSet: 'internal',
          status: 'filled',
          spoken: false,
          staffLine: 'Intern: Ola Fiktiv (admin)',
          value: 'Ola Fiktiv',
          source: 'admin',
          text: 'Intern: Ola Fiktiv (admin)',
        },
      ],
    }],
    staffBox: {
      title: 'Internt',
      goal: '1 felt åpne',
      lines: [
        { dataSet: 'internal', status: 'open', spoken: false, text: 'Hvilket nummer ringer vi?' },
        { dataSet: 'internal', status: 'open', spoken: true, text: 'Hva heter eieren?', quote: 'Hva heter eieren?' },
      ],
    },
  }));
  assert.match(html, /1\. Mål og CTA/);
  assert.doesNotMatch(html, /2\. Internt|7\. Internt/);
  assert.match(html, /<details/);
  assert.doesNotMatch(html, /<details[^>]*open/);
  assert.match(html, /Internt/);
  assert.match(html, /Intern: Ola Fiktiv \(admin\)/);
  assert.doesNotMatch(html, /Bekreft: Ola Fiktiv/);
  assert.match(html, /Hvilket nummer ringer vi\?/);
  assert.match(html, /«Hva heter eieren\?»/);
  assert.match(html, /text-\[#6B7280\]/);
});

test('conflict lines render before the staff-note branch: spoken quote, or muted with both candidates', () => {
  const html = renderToStaticMarkup(createElement(MeetingScriptAside, {
    title: 'Workshop-guide',
    sections: [{
      title: 'Bedrift',
      lines: [{
        status: 'conflict',
        spoken: true,
        text: 'Brukes nå: +4700000006 (kundeportalen)',
        quote: 'Kundeportalen sa +4700000006, workshopen sa +4700000007. Hva er riktig?',
        candidates: [{ value: '+4700000006', source: 'kundeportalen' }, { value: '+4700000007', source: 'workshopen' }],
      }],
    }],
    staffBox: {
      title: 'Internt',
      lines: [{
        dataSet: 'internal',
        status: 'conflict',
        spoken: false,
        text: 'Brukes nå: Kari Fiktiv (admin)',
        candidates: [{ value: 'Kari Fiktiv', source: 'admin' }, { value: 'Per Fiktiv', source: 'salgskortet' }],
      }],
    },
  }));
  assert.match(html, /«Kundeportalen sa \+4700000006, workshopen sa \+4700000007\. Hva er riktig\?»/);
  assert.match(html, /\+4700000007 \(workshopen\)/);
  assert.match(html, /Kari Fiktiv \(admin\)/);
  assert.match(html, /Per Fiktiv \(salgskortet\)/);
  const muted = html.slice(html.indexOf('data-status="conflict" data-spoken="false"'));
  assert.ok(muted.length < html.length);
  assert.doesNotMatch(muted, /«/);
});

test('staff notes carry one label and filled lines collapse their follow-ups', () => {
  const html = renderToStaticMarkup(createElement(MeetingScriptAside, {
    title: 'x',
    sections: [{
      title: 'Bedrift',
      lines: [
        { dataSet: 'internal', status: 'filled', spoken: false, staffLine: 'Intern: Kari Fiktiv (admin)', text: 'Intern: Kari Fiktiv (admin)' },
        {
          status: 'filled',
          spoken: true,
          text: 'Ring oss (admin)',
          quote: 'Hovedknappen er Ring oss.',
          value: 'Ring oss',
          items: [{ text: 'Skal knappen være lenger opp?', quote: 'Skal knappen være lenger opp?' }],
        },
      ],
    }],
  }));
  assert.doesNotMatch(html, /Internt\s*(<\/span>)?\s*<span>\s*Intern:/);
  assert.match(html, /Intern: Kari Fiktiv \(admin\)/);
  assert.match(html, /<details[^>]*>[\s\S]*Skal knappen være lenger opp\?[\s\S]*<\/details>/);
  assert.doesNotMatch(html, /<details[^>]*open/);
});

test('MeetingNotesModal keeps the sales script text and the project start box', () => {
  const html = renderToStaticMarkup(createElement(MeetingNotesModal, {
    businessName: 'Eksempel Verksted',
    quote: null,
    onPersist: () => {},
    onContinue: () => {},
  }));
  const start = html.indexOf('Spørsmål til møte');
  const end = html.indexOf('Prosjekt oppstarts tid');
  assert.ok(start > 0);
  assert.ok(end > start);
  const script = html.slice(start, end);
  let cursor = 0;
  for (const text of SCRIPT_TEXT) {
    const at = script.indexOf(text, cursor);
    assert.ok(at >= cursor, `missing or out of order: ${text}`);
    cursor = at + text.length;
  }
  assert.match(html, /tidligere prosjekter/);
  assert.match(html.slice(end), /Etter signert kontrakt/);
});

test('WorkshopGuidePanel renders the open and confirm counts from fetch', async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /\/api\/admin\/sales\/client-1\/workshop-guide$/);
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    return {
      ok: true,
      json: async () => ({
        schema: 'asoldi.workshop-guide/1',
        counts: { total: 4, open: 2, conflict: 1, filled: 1 },
        sections: [{
          stage: 'Mål og CTA',
          title: 'Mål og CTA',
          goal: '3 felt åpne',
          lines: [{ id: 'website-goal-category', fieldPath: 'website.goal.category', dataSet: 'website', status: 'open', text: 'Hva er målet?', spoken: true }],
        }],
        staffBox: {
          title: 'Internt',
          goal: '1 felt åpne',
          lines: [{ fieldPath: 'internal.callNumber', dataSet: 'internal', status: 'filled', spoken: false, staffLine: 'Intern: +4700000002', text: 'Intern: +4700000002' }],
        },
      }),
    };
  };
  const host = documentStub.createElement('div');
  documentStub.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(createElement(WorkshopGuidePanel, { clientId: 'client-1' }));
    });
    let text = '';
    for (let attempt = 0; attempt < 20 && !text.includes('felt åpne'); attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      text = host.textContent || '';
    }
    assert.match(text, /3 felt åpne · 1 å bekrefte/);
    assert.match(text, /Hva er målet\?/);
    assert.match(text, /Internt/);
    assert.match(text, /Intern: \+4700000002/);
    assert.doesNotMatch(text, /7\. Internt/);
  } finally {
    globalThis.fetch = previous;
  }
});

test('the unreadable notice sits in the staff box summary, and a redacted line hides its value', () => {
  const html = renderToStaticMarkup(createElement(MeetingScriptAside, {
    title: 'Workshop-guide',
    sections: [{
      title: 'Bedrift',
      lines: [
        { status: 'filled', spoken: true, value: 'kunden driver salongen', source: 'workshopen', redacted: true, text: 'kunden driver salongen (fra workshopen) (redigert, ikke les opp)', quote: 'Hva gjør dere?' },
        {
          status: 'conflict',
          spoken: true,
          text: 'Brukes nå: verdien er redigert (salgsmøtet)',
          quote: 'Hva er riktig?',
          candidates: [{ value: 'Ring kunden', source: 'salgsmøtet', redacted: true }, { value: 'Book time', source: 'demoen' }],
        },
      ],
    }],
    staffBox: { title: 'Internt', goal: '1 felt åpne', notice: 'Interne data kunne ikke leses', lines: [{ dataSet: 'internal', status: 'open', spoken: false, text: 'Hvilket nummer ringer vi?' }] },
  }));
  const summaries = [...html.matchAll(/<summary[^>]*>(.*?)<\/summary>/g)].map((match) => match[1].replace(/<[^>]+>/g, ''));
  assert.ok(summaries.some((text) => text === 'Spør (verdien er redigert, fra workshopen)'), summaries.join(' | '));
  assert.ok(summaries.every((text) => !/Bekreft: kunden/.test(text)));
  assert.ok(summaries.some((text) => /Internt.*Interne data kunne ikke leses/.test(text)), 'notice is in the summary');
  assert.doesNotMatch(html, /Ring kunden/);
  assert.match(html, /verdien er redigert \(salgsmøtet\)/);
  assert.match(html, /Book time \(demoen\)/);
});

test('a partly redacted list says Bekreft (noe er redigert) and a fully redacted one says Spør', () => {
  const html = renderToStaticMarkup(createElement(MeetingScriptAside, {
    title: 'Workshop-guide',
    sections: [{ title: 'Sider', lines: [
      { status: 'filled', spoken: true, value: 'kontaktsiden, Om kunden', source: 'workshopen', redacted: true, redactedPart: true, text: 'x', quote: 'Vi har kontaktsiden. Stemmer det?' },
      { status: 'filled', spoken: true, value: 'Om kunden', source: 'workshopen', redacted: true, text: 'x', quote: 'Trenger dere nye sider?' },
    ] }],
  }));
  const summaries = [...html.matchAll(/<summary[^>]*>(.*?)<\/summary>/g)].map((match) => match[1].replace(/<[^>]+>/g, ''));
  assert.ok(summaries.includes('Bekreft (noe er redigert, fra workshopen)'), summaries.join(' | '));
  assert.ok(summaries.includes('Spør (verdien er redigert, fra workshopen)'));
});
