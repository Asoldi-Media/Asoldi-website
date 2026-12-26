// Partner links between client sites: caps, no reciprocity inside 90 days, no same-industry
// same-town pair, business-name anchors, and a stable assignment when a member joins.
//
// Run: node --test scripts/seo-link-network.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { safeFetch } from '../lib/seo-ops/safe-fetch.js';

const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-link-network-'));
process.env.APP_DATA_DIR = dataDir;
process.env.DATA_DIR = '';
process.env.PERSIST_PRODUCTION_ENV = '0';

const net = await import('../lib/seo-ops/link-network.js');
const runtime = await import('../lib/runtime-mode.js');
const safeMode = await import('../lib/safe-mode.js');

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-01-05T00:00:00.000Z');

function atWeek(week) {
  return new Date(START + week * 7 * DAY);
}

function member(partial) {
  return {
    hasLinkNetwork: true,
    region: 'fjordfylke',
    cancelled: false,
    downgraded: false,
    unreachable: false,
    staging: false,
    ...partial,
  };
}

function grid() {
  const industries = ['bakeri', 'rørlegger', 'elektriker'];
  const towns = ['Nordvik', 'Sørhavn', 'Østli', 'Vestby'];
  const out = [];
  for (const industry of industries) {
    for (const town of towns) {
      const slug = `${industry}-${town}`.toLowerCase().replace(/[^a-z0-9]+/g, '');
      out.push(member({
        siteKey: `site-${slug}`,
        salesClientId: `client-${slug}`,
        businessName: `${industry} ${town} AS`,
        industry,
        town,
        domain: `${slug}.example`,
      }));
    }
  }
  return out;
}

function pairs(graph) {
  return (graph.edges || []).map((edge) => `${edge.from}>${edge.to}`).sort();
}

function outbound(graph, key) {
  return (graph.edges || []).filter((edge) => edge.from === key).map((edge) => edge.to).sort();
}

function assertCaps(graph, members) {
  const eligible = new Set(members.filter((row) => net.isMemberEligible(row)).map((row) => row.siteKey));
  const out = new Map();
  const inn = new Map();
  const seen = new Set();
  for (const edge of graph.edges || []) {
    assert.equal(eligible.has(edge.from), true, edge.from);
    assert.equal(eligible.has(edge.to), true, edge.to);
    assert.notEqual(edge.from, edge.to);
    const forward = `${edge.from}>${edge.to}`;
    assert.equal(seen.has(forward), false, 'duplicate edge');
    seen.add(forward);
    assert.equal(seen.has(`${edge.to}>${edge.from}`), false, `reciprocal ${forward}`);
    out.set(edge.from, (out.get(edge.from) || 0) + 1);
    inn.set(edge.to, (inn.get(edge.to) || 0) + 1);
    const target = members.find((row) => row.siteKey === edge.to);
    assert.equal(edge.anchor, target.businessName);
    assert.equal(net.pairAllowed(
      members.find((row) => row.siteKey === edge.from),
      target,
    ), true);
  }
  for (const count of out.values()) assert.ok(count <= net.PAGE_OUTBOUND_CAP, `outbound ${count}`);
  for (const count of inn.values()) assert.ok(count <= net.INBOUND_CAP, `inbound ${count}`);
}

test('the weekly loop is named and stays off in safe mode', () => {
  assert.ok(runtime.KNOWN_LOOPS.includes('linkNetwork'));
  assert.equal(safeMode.BACKGROUND_JOBS.linkNetwork.safe, 'off');
});

test('twelve sites over six months stay inside the caps, with no reciprocal or same-town pair', () => {
  const members = grid();
  assert.equal(members.length, 12);
  let graph = null;
  let stable = null;
  for (let week = 0; week < 26; week += 1) {
    const now = atWeek(week);
    const live = members.map((row) => ({ ...row }));
    if (week >= 16) live[0] = { ...live[0], cancelled: true };
    graph = net.rebuildAssignment(live, graph, { now });
    assertCaps(graph, live);
    const served = new Set();
    for (const row of live) {
      const page = net.pageLinksFor(row.siteKey, { members: live, graph, now });
      assert.ok(page.links.length <= net.PAGE_OUTBOUND_CAP);
      for (const link of page.links) {
        assert.equal(link.anchor, live.find((item) => `https://${item.domain}/` === link.href).businessName);
        served.add(link.href);
      }
    }
    assert.equal([...served].some((href) => href.includes(live[0].domain) && week >= 16), false);
    if (week === 1) stable = pairs(graph);
    if (week > 1 && week < 16) assert.deepEqual(pairs(graph), stable, `week ${week} reshuffled`);
  }
  assert.equal((graph.edges || []).some((edge) => edge.from === members[0].siteKey || edge.to === members[0].siteKey), false);
});

test('anchors stay business names, including Norwegian letters, and a post gets at most one', () => {
  const bakery = member({
    siteKey: 'bakery', salesClientId: 'c-bakery', businessName: 'Ærlig Bakeri AS', industry: 'bakeri', town: 'Tromsø', domain: 'aerlig.example',
  });
  const plumber = member({
    siteKey: 'plumber', salesClientId: 'c-plumber', businessName: 'Båt & Rør AS', industry: 'rørlegger', town: 'Tromsø', domain: 'baat.example',
  });
  const other = member({
    siteKey: 'other', salesClientId: 'c-other', businessName: 'Østli Elektro AS', industry: 'elektriker', town: 'Bodø', domain: 'ostli.example',
  });
  const members = [bakery, plumber, other];
  const graph = {
    killed: false,
    edges: [
      { from: 'bakery', to: 'plumber', anchor: 'beste rørlegger', assignedAt: '2026-01-05T00:00:00.000Z' },
      { from: 'bakery', to: 'other', anchor: 'Østli Elektro AS', assignedAt: '2026-01-05T00:00:00.000Z' },
    ],
  };
  const page = net.pageLinksFor('bakery', { members, graph, now: atWeek(0) });
  assert.deepEqual(page.links.map((link) => link.anchor).sort(), ['Båt & Rør AS', 'Østli Elektro AS']);
  assert.ok(page.links.every((link) => link.href.startsWith('https://') && link.href.endsWith('/')));
  const post = net.pickNetworkLink('bakery', 'rørlegger vakt', { members, graph, now: atWeek(0) });
  assert.equal(post.anchor, 'Båt & Rør AS');
  assert.equal(post.href, 'https://baat.example/');
  assert.equal(net.pickNetworkLink('bakery', 'rørlegger vakt', { members, graph, now: atWeek(0) }).href, post.href);
  assert.equal(net.pickNetworkLink('bakery', '', { members, graph, now: atWeek(0) }), null);
  assert.equal(net.pickNetworkLink('bakery', 'keramisk coating', { members, graph, now: atWeek(0) }), null);
  assert.equal(net.pickNetworkLink('bakery', 'rørlegger vakt'), null);
});

test('same industry in the same town never links, including æ ø å spellings', () => {
  const a = member({
    siteKey: 'a', businessName: 'Tromsø Frisør AS', industry: 'Frisør', town: 'Tromsø', domain: 'a.example',
  });
  const b = member({
    siteKey: 'b', businessName: 'Tromso Frisor AS', industry: 'Frisor', town: 'Tromso', domain: 'b.example',
  });
  const c = member({
    siteKey: 'c', businessName: 'Bodø Frisør AS', industry: 'Frisør', town: 'Bodø', domain: 'c.example',
  });
  assert.equal(net.pairAllowed(a, b), false);
  assert.equal(net.pairAllowed(a, c), true);
  const graph = net.rebuildAssignment([a, b, c], null, { now: atWeek(0) });
  assert.equal(pairs(graph).some((pair) => pair.includes('a') && pair.includes('>b') || pair === 'b>a'), false);
  assert.ok(pairs(graph).includes('a>c') || pairs(graph).includes('c>a'));
});

test('a cancelled, downgraded, unreachable or staging member is gone on the next read', () => {
  const members = grid().slice(0, 6);
  const graph = net.rebuildAssignment(members, null, { now: atWeek(0) });
  assert.ok(graph.edges.length > 0);
  const target = graph.edges[0].to;
  for (const flag of ['cancelled', 'downgraded', 'unreachable', 'staging']) {
    const live = members.map((row) => (row.siteKey === target ? { ...row, [flag]: true, hasLinkNetwork: flag === 'downgraded' ? false : row.hasLinkNetwork } : row));
    for (const row of live) {
      const page = net.pageLinksFor(row.siteKey, { members: live, graph, now: atWeek(1) });
      assert.equal(page.links.some((link) => link.href === `https://${members.find((item) => item.siteKey === target).domain}/`), false, flag);
    }
    assert.deepEqual(net.pageLinksFor(target, { members: live, graph, now: atWeek(1) }).links, []);
  }
});

test('a new member changes only its own links and those of at most k others', () => {
  const members = grid().slice(0, 8);
  const first = net.rebuildAssignment(members, null, { now: atWeek(0) });
  const before = new Map(members.map((row) => [row.siteKey, outbound(first, row.siteKey)]));
  const extra = grid()[8];
  const second = net.rebuildAssignment([...members, extra], first, { now: atWeek(1) });
  let changed = 0;
  for (const row of members) {
    const next = outbound(second, row.siteKey);
    const prev = before.get(row.siteKey);
    for (const key of prev) assert.ok(next.includes(key), `${row.siteKey} lost ${key}`);
    if (next.length !== prev.length) changed += 1;
  }
  assert.ok(changed <= net.NEW_MEMBER_TOUCH_CAP, `touched ${changed}`);
  assert.ok(outbound(second, extra.siteKey).length > 0, 'the new member gets links of its own');
  assertCaps(second, [...members, extra]);
});

test('a reverse link waits 90 days after the forward link is removed', () => {
  const [a, b] = grid();
  const history = [{ from: a.siteKey, to: b.siteKey, assignedAt: new Date(START - 10 * DAY).toISOString(), removedAt: new Date(START).toISOString() }];
  const graph = { members: [], edges: [], history, killed: false };
  assert.equal(net.reciprocityBlocks(b.siteKey, a.siteKey, graph, new Date(START + 30 * DAY)), true);
  assert.equal(net.reciprocityBlocks(b.siteKey, a.siteKey, graph, new Date(START + 100 * DAY)), false);
  const soon = net.rebuildAssignment([a, b], graph, { now: new Date(START + 30 * DAY) });
  assert.equal(pairs(soon).includes(`${b.siteKey}>${a.siteKey}`), false);
  assert.equal(pairs(soon).filter((pair) => pair === `${a.siteKey}>${b.siteKey}` || pair === `${b.siteKey}>${a.siteKey}`).length <= 1, true);
});

test('kill switch: every read is empty', () => {
  const members = grid().slice(0, 4);
  const graph = { ...net.rebuildAssignment(members, null, { now: atWeek(0) }), killed: true };
  assert.deepEqual(net.pageLinksFor(members[0].siteKey, { members, graph, now: atWeek(1) }), { enabled: false, links: [] });
  assert.equal(net.pickNetworkLink(members[0].siteKey, members[1].industry, { members, graph, now: atWeek(1) }), null);
});

test('two rebuilds of the same members do not race the file into a broken graph', async () => {
  const store = net.createNetworkStore();
  const members = grid().slice(0, 6);
  const now = atWeek(0);
  const admit = async () => true;
  await Promise.all([
    net.rebuildStored(members, { now, store, probe: admit }),
    net.rebuildStored(members, { now, store, probe: admit }),
  ]);
  const graph = net.readNetwork(store);
  assertCaps(graph, members);
  assert.deepEqual(pairs(graph), pairs(net.rebuildAssignment(members, null, { now })));
});

test('site-config stays unchanged while the switch is off, and is true only for an allow-listed live site', async () => {
  const { defaultAutomationSettings } = await import('../data/automation-settings.js');
  const site = {
    site_key: 'site-bakerinordvik',
    name: 'Bakeri Nordvik AS',
    domain: 'bakerinordvik.example',
    websitePlan: 'tier-2-seo',
    deliveryPhase: 'client',
  };
  const config = { id: 's', name: site.name, domain: site.domain };
  const off = net.applyLinkNetworkSiteConfig(config, site, { settings: defaultAutomationSettings() });
  assert.equal(Object.prototype.hasOwnProperty.call(off, 'linkNetwork'), false);
  const settings = defaultAutomationSettings();
  settings.seo.linkNetwork = { enabled: true, mode: 'auto', paused: null };
  const seoSettings = { safeMode: { schedulers: { 'blog-scheduler': { allowSites: [site.site_key] } } } };
  const client = {
    id: 'c-bakeri',
    businessName: 'Bakeri Nordvik AS',
    industry: 'bakeri',
    makerRun: { goLive: { target: 'production', liveVerifiedAt: '2026-01-01T00:00:00.000Z' } },
  };
  const graph = { members: [site.site_key], edges: [], killed: false };
  const on = net.applyLinkNetworkSiteConfig(config, site, { settings, seoSettings, killed: false, client, graph });
  assert.equal(on.linkNetwork.enabled, true);
  const absent = net.applyLinkNetworkSiteConfig(config, site, {
    settings, seoSettings, killed: false, client, graph: { members: ['other-site'], edges: [], killed: false },
  });
  assert.equal(absent.linkNetwork.enabled, false);
  const noIndustry = net.applyLinkNetworkSiteConfig(config, site, {
    settings, seoSettings, killed: false, client: { ...client, industry: '' }, graph,
  });
  assert.equal(noIndustry.linkNetwork.enabled, false);
  const other = net.applyLinkNetworkSiteConfig(config, { ...site, site_key: 'someone-else' }, { settings, seoSettings, killed: false });
  assert.equal(other.linkNetwork.enabled, false);
  const killed = net.applyLinkNetworkSiteConfig(config, site, { settings, seoSettings, killed: true });
  assert.equal(killed.linkNetwork.enabled, false);
  const cancelled = net.applyLinkNetworkSiteConfig(config, { ...site, deliveryPhase: 'cancelled' }, { settings, seoSettings, killed: false });
  assert.equal(cancelled.linkNetwork.enabled, false);
  let loads = 0;
  const loadClient = () => {
    loads += 1;
    return client;
  };
  const unlisted = net.applyLinkNetworkSiteConfig(config, { ...site, site_key: 'someone-else' }, { settings, seoSettings, killed: false, loadClient });
  assert.equal(unlisted.linkNetwork.enabled, false);
  assert.equal(loads, 0, 'a site that is not allow-listed must not load sales data');
  loads = 0;
  net.applyLinkNetworkSiteConfig(config, site, { settings, seoSettings, killed: false, loadClient });
  assert.equal(loads, 1);
});

const liveGo = { goLive: { target: 'production', liveVerifiedAt: '2026-01-01T00:00:00.000Z' } };

function siteRow(key, phase = 'client') {
  return { site_key: key, name: key, domain: `${key}.example`, websitePlan: 'tier-2-seo', deliveryPhase: phase };
}

test('only a live production client is a member', () => {
  const client = { id: 'c-live', businessName: 'Fjell Bakeri AS', industry: 'bakeri', makerRun: liveGo };
  assert.equal(net.isMemberEligible(net.memberFromSite(siteRow('live-1'), client)), true);
  assert.equal(net.isMemberEligible(net.memberFromSite(siteRow('live-1', 'development'), client)), false);
  assert.equal(net.isMemberEligible(net.memberFromSite(siteRow('live-1', 'archived'), client)), false);
  const { makerRun, ...unverified } = client;
  assert.equal(makerRun.goLive.target, 'production');
  assert.equal(net.isMemberEligible(net.memberFromSite(siteRow('live-1'), unverified)), false);
  const testTarget = { ...client, makerRun: { goLive: { target: 'test', liveVerifiedAt: liveGo.goLive.liveVerifiedAt } } };
  assert.equal(net.isMemberEligible(net.memberFromSite(siteRow('live-1'), testTarget)), false);
});

test('the town comes from the plan summary, never the street address', () => {
  const street = net.memberFromSite(siteRow('gate'), {
    id: 'c-gate', businessName: 'Gate AS', industry: 'bakeri', businessAddress: 'Storgata 1', makerRun: liveGo,
  });
  assert.equal(street.town, '');
  const osloA = net.memberFromSite(siteRow('frisor-a'), {
    id: 'c-fa', businessName: 'Klipp A AS', industry: 'Frisør', businessAddress: 'Storgata 1, 0150 Oslo', makerRun: liveGo,
  });
  const osloB = net.memberFromSite(siteRow('frisor-b'), {
    id: 'c-fb', businessName: 'Klipp B AS', industry: 'Frisør', businessAddress: 'Kirkegata 5, 0151 Oslo, Norge', makerRun: liveGo,
  });
  assert.equal(osloA.town, '');
  assert.equal(osloB.town, '');
  assert.equal(net.pairAllowed(osloA, osloB), false);
  const named = net.memberFromSite(siteRow('named'), {
    id: 'c-named', businessName: 'Navn AS', industry: 'bakeri', businessAddress: 'Storgata 1', planSummary: { town: 'Nordvik' }, makerRun: liveGo,
  });
  assert.equal(named.town, 'Nordvik');
});

test('a site with no town pairs only across a known different region and industry', () => {
  const base = { town: '', businessName: 'Uten Sted AS', salesClientId: 'c-x', hasLinkNetwork: true };
  const a = member({ ...base, siteKey: 'nt-a', industry: 'bakeri', region: 'Fylke A', domain: 'nta.example' });
  const otherIndustry = member({ ...base, siteKey: 'nt-b', industry: 'rorlegger', region: 'Fylke B', domain: 'ntb.example', salesClientId: 'c-y' });
  const sameIndustry = member({ ...base, siteKey: 'nt-c', industry: 'bakeri', region: 'Fylke B', domain: 'ntc.example', salesClientId: 'c-z' });
  const sameRegion = member({ ...base, siteKey: 'nt-d', industry: 'elektriker', region: 'Fylke A', domain: 'ntd.example', salesClientId: 'c-w' });
  assert.equal(net.pairAllowed(a, otherIndustry), true);
  assert.equal(net.pairAllowed(a, sameIndustry), false);
  assert.equal(net.pairAllowed(a, sameRegion), false);
});

test('the same owner or the same organisation number is not a pair', () => {
  const a = member({ siteKey: 'own-a', salesClientId: 'c-same', businessName: 'Eier Bakeri AS', industry: 'bakeri', town: 'Nordvik', domain: 'eierbakeri.example', orgNumber: '999888777' });
  const b = member({ siteKey: 'own-b', salesClientId: 'c-same', businessName: 'Eier Kafe AS', industry: 'kafe', town: 'Nordvik', domain: 'eierkafe.example' });
  const c = member({ siteKey: 'own-c', salesClientId: 'c-other', businessName: 'Annen AS', industry: 'maler', town: 'Nordvik', domain: 'annenorg.example', orgNumber: '999 888 777' });
  assert.equal(net.pairAllowed(a, b), false);
  assert.equal(net.pairAllowed(a, c), false);
  assert.equal(net.rebuildAssignment([a, b], null, { now: atWeek(0) }).edges.length, 0);
});

test('www and punycode are one host, and an æøå domain stays a member', () => {
  const apex = member({ siteKey: 'apex', salesClientId: 'c-apex', businessName: 'Fjord Bakeri AS', industry: 'bakeri', town: 'Nordvik', domain: 'fjordbakeri.example' });
  const www = member({ siteKey: 'www', salesClientId: 'c-www', businessName: 'Fjord Kafe AS', industry: 'kafe', town: 'Nordvik', domain: 'www.fjordbakeri.example' });
  assert.equal(net.rebuildAssignment([apex, www], null, { now: atWeek(0) }).edges.length, 0);
  const idn = 'frisør-nordvik.example';
  const idnMember = member({ siteKey: 'idn', businessName: 'Frisør Nordvik AS', industry: 'frisør', town: 'Nordvik', domain: idn });
  assert.equal(net.isMemberEligible(idnMember), true);
  const other = member({ siteKey: 'idn-b', businessName: 'Nordvik Elektro AS', industry: 'elektriker', town: 'Nordvik', domain: 'nordvikelektro.example' });
  const page = net.pageLinksFor('idn-b', { members: [idnMember, other], graph: { edges: [{ from: 'idn-b', to: 'idn' }] }, now: atWeek(0) });
  assert.deepEqual(page.links.map((link) => link.href), [`https://${domainToASCII(idn)}/`]);
  const unicode = member({ siteKey: 'uni', businessName: 'Bær AS', industry: 'bakeri', town: 'Nordvik', domain: 'bær.example' });
  const puny = member({ siteKey: 'puny', businessName: 'Bær Kafe AS', industry: 'kafe', town: 'Nordvik', domain: domainToASCII('bær.example') });
  const third = member({ siteKey: 'third', businessName: 'Annen AS', industry: 'maler', town: 'Nordvik', domain: 'annenhost.example' });
  const sameHost = net.rebuildAssignment([unicode, puny, third], null, { now: atWeek(0) });
  assert.equal(sameHost.edges.some((edge) => (edge.from === 'uni' && edge.to === 'puny') || (edge.from === 'puny' && edge.to === 'uni')), false);
});

test('a rekeyed site does not reverse the link inside 90 days', () => {
  const a = member({ siteKey: 'aaa', salesClientId: 'c-a', businessName: 'Bakeri A AS', industry: 'bakeri', town: 'Nordvik', domain: 'bakeria.example' });
  const b = member({ siteKey: 'bbb', salesClientId: 'c-b', businessName: 'Ror B AS', industry: 'rorlegger', town: 'Nordvik', domain: 'rorb.example' });
  const week0 = net.rebuildAssignment([a, b], null, { now: atWeek(0) });
  assert.ok(week0.edges.some((edge) => edge.from === 'aaa' && edge.to === 'bbb'));
  assert.equal(week0.edges[0].fromClientId, 'c-a');
  assert.equal(week0.edges[0].toClientId, 'c-b');
  const week1 = net.rebuildAssignment([a, { ...b, siteKey: 'bbb-new' }], week0, { now: atWeek(1) });
  assert.equal(week1.edges.some((edge) => edge.from === 'bbb-new' && edge.to === 'aaa'), false);
  const removed = week1.history.find((row) => row.to === 'bbb' || row.from === 'bbb');
  assert.equal(removed.fromClientId, 'c-a');
  assert.equal(removed.toClientId, 'c-b');
});

test('the same town name in two known regions is not a pair', () => {
  const a = member({ siteKey: 'nes-a', businessName: 'Nes Bakeri AS', industry: 'bakeri', town: 'Nes', region: 'Fylke A', domain: 'nesbakeri.example' });
  const b = member({ siteKey: 'nes-b', businessName: 'Nes Ror AS', industry: 'rorlegger', town: 'Nes', region: 'Fylke B', domain: 'nesror.example' });
  assert.equal(net.pairAllowed(a, b), false);
});

test('members are ordered by code unit, so æ does not sort ahead of z', () => {
  const rows = ['æ-site', 'z-site', 'a-site'].map((siteKey, index) => member({
    siteKey,
    salesClientId: `c-${index}`,
    businessName: `${siteKey} AS`,
    industry: ['bakeri', 'rorlegger', 'elektriker'][index],
    town: 'Nordvik',
    domain: `ord${index}.example`,
  }));
  const graph = net.rebuildAssignment(rows, null, { now: atWeek(0) });
  assert.deepEqual(graph.members, ['a-site', 'z-site', 'æ-site']);
});

test('a probe that leaves the host is not OK, and the weekly rebuild drops that site', async () => {
  const target = member({ siteKey: 'probe', salesClientId: 'c-probe', businessName: 'Probe AS', industry: 'bakeri', town: 'Nordvik', domain: 'probe.example' });
  const offHost = await net.probeMemberTarget(target, {
    fetchImpl: async () => ({ ok: true, url: 'https://other.example/', redirects: [{ to: 'https://other.example/' }] }),
  });
  assert.equal(offHost, false);
  const sameHost = await net.probeMemberTarget(target, {
    fetchImpl: async (_url, options) => {
      assert.ok(options.timeoutMs <= 4000);
      return { ok: true, url: 'https://www.probe.example/om', redirects: [{ to: 'https://www.probe.example/om' }] };
    },
  });
  assert.equal(sameHost, true);
  const settings = await import('../data/automation-settings.js');
  const current = settings.getAutomationSettings();
  settings.saveAutomationSettings({
    ...current,
    seo: { ...current.seo, linkNetwork: { enabled: true, mode: 'auto', paused: null } },
  }, { by: 'test' });
  settings.invalidateAutomationSettingsCache();
  try {
    const rows = [target, member({ siteKey: 'keep', salesClientId: 'c-keep', businessName: 'Keep AS', industry: 'rorlegger', town: 'Nordvik', domain: 'keep.example' })];
    const ran = await net.runLinkNetworkTick({
      now: atWeek(40),
      members: rows,
      probe: async (row) => row.siteKey !== 'probe',
    });
    assert.equal(ran.ran, true, ran.reason || '');
    const graph = net.readNetwork();
    assert.equal(graph.members.includes('probe'), false);
    assert.equal(graph.members.includes('keep'), true);
  } finally {
    const again = settings.getAutomationSettings({ fresh: true });
    settings.saveAutomationSettings({
      ...again,
      seo: { ...again.seo, linkNetwork: { enabled: false, mode: 'shadow', paused: null } },
    }, { by: 'test' });
    settings.invalidateAutomationSettingsCache();
  }
});

test('a partner who leaves is replaced, and links that did not involve them stay', () => {
  const a = member({ siteKey: 'ref-a', salesClientId: 'c-ra', businessName: 'A AS', industry: 'bakeri', town: 'Nordvik', domain: 'refa.example' });
  const b = member({ siteKey: 'ref-b', salesClientId: 'c-rb', businessName: 'B AS', industry: 'rorlegger', town: 'Nordvik', domain: 'refb.example' });
  const c = member({ siteKey: 'ref-c', salesClientId: 'c-rc', businessName: 'C AS', industry: 'elektriker', town: 'Nordvik', domain: 'refc.example' });
  const d = member({ siteKey: 'ref-d', salesClientId: 'c-rd', businessName: 'D AS', industry: 'maler', town: 'Sorhavn', domain: 'refd.example' });
  const previous = {
    members: ['ref-a', 'ref-b', 'ref-c', 'ref-d'],
    edges: [
      { from: 'ref-a', to: 'ref-b', anchor: 'B AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-ra', toClientId: 'c-rb', fromHost: 'refa.example', toHost: 'refb.example' },
      { from: 'ref-c', to: 'ref-d', anchor: 'D AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-rc', toClientId: 'c-rd', fromHost: 'refc.example', toHost: 'refd.example' },
    ],
    history: [],
  };
  const second = net.rebuildAssignment([a, { ...b, cancelled: true }, c, d], previous, { now: atWeek(1) });
  assert.deepEqual(second.edges.filter((edge) => edge.from === 'ref-c').map((edge) => edge.to), ['ref-d']);
  assert.deepEqual(second.edges.filter((edge) => edge.from === 'ref-d').map((edge) => edge.to), []);
  assert.ok(second.edges.some((edge) => edge.from === 'ref-a' && edge.to !== 'ref-b'));
  assert.equal(second.edges.some((edge) => edge.from === 'ref-b' || edge.to === 'ref-b'), false);
});

test('the kill switch records who turned it and when', async () => {
  const store = net.createNetworkStore();
  await net.setNetworkKilled(true, { store, by: 'ada', at: '2026-04-01T00:00:00.000Z' });
  await net.setNetworkKilled(false, { store, by: 'bea', at: '2026-04-02T00:00:00.000Z' });
  const graph = net.readNetwork(store);
  assert.equal(graph.killed, false);
  assert.deepEqual(graph.killLog, [
    { killed: true, by: 'ada', at: '2026-04-01T00:00:00.000Z' },
    { killed: false, by: 'bea', at: '2026-04-02T00:00:00.000Z' },
  ]);
});

test('rebuildStored probes unless the caller passes probe: false', async () => {
  const store = net.createNetworkStore();
  await store.updateGlobal('linkNetwork', () => ({}));
  const rows = [
    member({ siteKey: 'def-a', salesClientId: 'c-def-a', businessName: 'Def Alfa AS', industry: 'bakeri', town: 'Nordvik', domain: 'def-a.example' }),
    member({ siteKey: 'def-b', salesClientId: 'c-def-b', businessName: 'Def Beta AS', industry: 'rorlegger', town: 'Nordvik', domain: 'def-b.example' }),
  ];
  const probed = await net.rebuildStored(rows, { store, now: atWeek(3) });
  assert.deepEqual(probed.members, []);
  const skipped = await net.rebuildStored(rows, { store, now: atWeek(4), probe: false });
  assert.ok(skipped.members.includes('def-a'));
  assert.ok(skipped.members.includes('def-b'));
});

test('the probe asks the member host, including a doubled www', async () => {
  const domain = 'www.www.probe-host.example';
  let seen = '';
  await net.probeMemberTarget({ domain }, {
    fetchImpl: async (url) => { seen = url; return { ok: false }; },
  });
  assert.equal(net.hostOf(new URL(seen).hostname), net.hostOf(domain));
});

test('a dry-run erase reads a directory that has no seo-ops folder and creates nothing', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-plan-'));
  try {
    const personal = await import('../lib/personal-data.js');
    const out = await personal.getStore('link-network').erase('c-plan-empty', { dryRun: true, dataDir: other, site: null, client: null });
    assert.equal(out.action, 'none');
    assert.equal(existsSync(join(other, 'seo-ops')), false);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('erasing another data directory does not back that graph up into this process', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-foreign-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    writeFileSync(join(other, 'seo-ops', 'link-network.json'), JSON.stringify({
      version: 1,
      killed: false,
      members: ['fx', 'fy', 'fz'],
      edges: [
        { from: 'fx', to: 'fy', anchor: 'Fy AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-fx', toClientId: 'c-fy' },
        { from: 'fy', to: 'fz', anchor: 'Fz AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-fy', toClientId: 'c-fz-foreign-marker' },
      ],
      history: [],
    }));
    const backups = join(dataDir, 'backups');
    const before = new Set(existsSync(backups) ? readdirSync(backups) : []);
    const personal = await import('../lib/personal-data.js');
    const out = await personal.getStore('link-network').erase('c-fx', { dryRun: false, dataDir: other, site: null, client: null });
    assert.equal(out.action, 'delete');
    const added = (existsSync(backups) ? readdirSync(backups) : []).filter((name) => !before.has(name));
    const leaked = added.filter((name) => readFileSync(join(backups, name), 'utf8').includes('c-fz-foreign-marker'));
    assert.deepEqual(leaked, []);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('erase removes history by client id and uses the caller data directory', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-erase-'));
  mkdirSync(join(other, 'seo-ops'), { recursive: true });
  const file = join(other, 'seo-ops', 'link-network.json');
  writeFileSync(file, JSON.stringify({
    version: 1,
    killed: false,
    members: ['pd-other'],
    edges: [{ from: 'pd-other', to: 'pd-gone', anchor: 'Gone AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-other', toClientId: 'c-gone' }],
    history: [{ from: 'pd-gone', to: 'pd-other', assignedAt: '2026-01-05T00:00:00.000Z', removedAt: '2026-01-06T00:00:00.000Z' }],
  }));
  const personal = await import('../lib/personal-data.js');
  const row = personal.getStore('link-network');
  const plan = await row.erase('c-gone', { dryRun: true, site: null, client: null, dataDir: other });
  assert.ok(plan.records >= 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).edges.length, 1);
  await row.erase('c-gone', { dryRun: false, site: null, client: null, dataDir: other });
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(after.edges.length, 0);
  assert.equal(after.history.length, 0);
  rmSync(other, { recursive: true, force: true });
});

test('a real erase removes the client from every link-network backup', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-'));
  try {
    const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');
    const store = createSeoOpsStore({ dataDir: other });
    const graph = (builtAt) => ({
      version: 1,
      killed: false,
      builtAt,
      members: ['bakke', 'holm', 'vik'],
      edges: [
        { from: 'holm', to: 'bakke', anchor: 'Bakke Bakeri AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-holm', toClientId: 'c-bakke' },
        { from: 'holm', to: 'vik', anchor: 'Vik Maler AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-holm', toClientId: 'c-vik' },
      ],
      history: [
        { from: 'bakke', to: 'holm', assignedAt: '2026-01-01T00:00:00.000Z', removedAt: '2026-01-02T00:00:00.000Z', fromClientId: 'c-bakke', toClientId: 'c-holm' },
      ],
    });
    await store.updateGlobal('linkNetwork', () => graph('2026-01-05T00:00:00.000Z'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await store.updateGlobal('linkNetwork', () => graph('2026-01-12T00:00:00.000Z'));
    const backups = join(other, 'backups');
    const named = readdirSync(backups).filter((name) => name.startsWith('seo-ops__link-network.json'));
    assert.ok(named.length >= 2, 'two writes keep two graph backups');
    assert.ok(named.some((name) => readFileSync(join(backups, name), 'utf8').includes('c-bakke')));
    const personal = await import('../lib/personal-data.js');
    const out = await personal.getStore('link-network').erase('c-bakke', { dryRun: false, dataDir: other, site: null, client: null });
    assert.equal(out.action, 'delete');
    const copies = readdirSync(backups);
    assert.ok(copies.length >= 1);
    for (const name of copies) {
      const raw = readFileSync(join(backups, name), 'utf8');
      assert.equal(raw.includes('c-bakke'), false, name);
      assert.equal(raw.includes('Bakke Bakeri AS'), false, name);
    }
    assert.ok(copies.some((name) => readFileSync(join(backups, name), 'utf8').includes('c-holm')));
    const live = readFileSync(join(other, 'seo-ops', 'link-network.json'), 'utf8');
    assert.equal(live.includes('c-bakke'), false);
    assert.equal(live.includes('Bakke Bakeri AS'), false);
    assert.equal(live.includes('c-holm'), true);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('a dry-run erase of a corrupt graph reports the same error as a real erase', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-corrupt-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    const file = join(other, 'seo-ops', 'link-network.json');
    writeFileSync(file, '["not-an-object"]');
    const personal = await import('../lib/personal-data.js');
    const row = personal.getStore('link-network');
    const ctx = { dataDir: other, site: null, client: null };
    let dry = null;
    let real = null;
    try {
      await row.erase('c-corrupt', { ...ctx, dryRun: true });
    } catch (error) {
      dry = error;
    }
    try {
      await row.erase('c-corrupt', { ...ctx, dryRun: false });
    } catch (error) {
      real = error;
    }
    assert.equal(dry?.code, 'corrupt');
    assert.equal(real?.code, 'corrupt');
    assert.equal(dry?.message, real?.message);
    assert.equal(readFileSync(file, 'utf8'), '["not-an-object"]');
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('erase under a held lock uses the caller lock timings', { timeout: 5_000 }, async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-held-lock-'));
  const seo = await import('../lib/seo-ops/store.js');
  const store = seo.createSeoOpsStore({ dataDir: other });
  await store.updateGlobal('linkNetwork', () => ({
    version: 1,
    killed: false,
    members: ['lock-a', 'lock-b'],
    edges: [{ from: 'lock-a', to: 'lock-b', anchor: 'Lock B AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-lock-a', toClientId: 'c-lock-b' }],
    history: [],
  }));
  const path = join(other, 'seo-ops', 'link-network.json');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const inLock = new Promise((resolve) => { entered = resolve; });
  const holder = seo.withSeoOpsFileLock(path, async () => {
    entered();
    await gate;
  });
  try {
    await inLock;
    const personal = await import('../lib/personal-data.js');
    const started = Date.now();
    await assert.rejects(
      () => personal.getStore('link-network').erase('c-lock-a', {
        dryRun: false,
        dataDir: other,
        site: null,
        client: null,
        lock: { timeoutMs: 80, staleMs: 10_000, refreshMs: 50 },
      }),
      (error) => error?.code === 'busy',
    );
    assert.ok(Date.now() - started < 3_000);
  } finally {
    release();
    await holder;
    rmSync(other, { recursive: true, force: true });
  }
});

test('partner-link switch paths are listed with the hub settings', async () => {
  const settings = await import('../data/automation-settings.js');
  assert.deepEqual([...settings.LINK_NETWORK_SETTING_PATHS], ['seo.linkNetwork.enabled', 'seo.linkNetwork.mode']);
});

test('the admin card lists each site\'s links and shows a fetch error once', () => {
  const source = readFileSync(new URL('../app/pages/Admin/sections/LinkNetworkCard.tsx', import.meta.url), 'utf8');
  assert.match(source, /linksBySite/);
  assert.equal(source.split('text-red-400').length - 1, 1);
  assert.equal(source.split('catch {').length - 1, 2);
  assert.match(source, /Showing the first 50/);
  assert.match(source, /pending/);
  assert.match(source, /body\.error/);
});

const admit = async () => true;

test('probes run a few at a time and one throw does not skip the rest', async () => {
  assert.equal(net.PROBE_CONCURRENCY, 4);
  const rows = Array.from({ length: 8 }, (_, i) => member({
    siteKey: `member-${i}`,
    salesClientId: `c-member-${i}`,
    businessName: `Member ${i} AS`,
    industry: ['bakeri', 'rorlegger', 'elektriker', 'maler'][i % 4],
    town: 'Nordvik',
    domain: `member-${i}.example.invalid`,
  }));
  let active = 0;
  let max = 0;
  const seen = [];
  await net.excludeUnprobed(rows, {
    probe: async (row) => {
      seen.push(row.siteKey);
      active += 1;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      if (row.siteKey === 'member-3') throw new Error('down');
      return true;
    },
  });
  assert.equal(max, 4);
  assert.equal(seen.length, 8);
  assert.ok(seen.includes('member-3'));
});

test('a pass where most probes fail keeps the previous graph and stays due for the next tick', async () => {
  const store = net.createNetworkStore();
  const rows = Array.from({ length: 6 }, (_, i) => member({
    siteKey: `out-${i}`,
    salesClientId: `c-out-${i}`,
    businessName: `Out ${i} AS`,
    industry: ['bakeri', 'rorlegger', 'elektriker'][i % 3],
    town: i < 3 ? 'Nordvik' : 'Sorhavn',
    domain: `out${i}.example`,
  }));
  const first = await net.rebuildStored(rows, { store, now: atWeek(0), probe: admit });
  assert.ok(first.edges.length > 0);
  const outage = await net.rebuildStored(rows, { store, now: atWeek(1), probe: async () => false });
  assert.equal(outage.builtAt, first.builtAt);
  assert.deepEqual(pairs(outage), pairs(first));
  const sixHoursLater = new Date(atWeek(1).getTime() + 6 * 60 * 60 * 1000);
  assert.equal(net.linkNetworkDue(outage, sixHoursLater), true);
  const half = await net.rebuildStored(rows, {
    store,
    now: atWeek(2),
    probe: async (row) => row.siteKey !== 'out-0' && row.siteKey !== 'out-1',
  });
  assert.equal(half.members.includes('out-0'), false);
  assert.notEqual(half.builtAt, first.builtAt);
});

test('a rebuild past about 20 seconds is the one that runs in the background', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => member({
    siteKey: `cap-${i}`, businessName: `Cap ${i} AS`, industry: 'bakeri', town: 'Nordvik', domain: `cap${i}.example`,
  }));
  assert.equal(net.rebuildMayBlock(twenty), false);
  assert.equal(net.rebuildMayBlock([...twenty, member({
    siteKey: 'cap-extra', businessName: 'Cap Extra AS', industry: 'rorlegger', town: 'Nordvik', domain: 'cap-extra.example',
  })]), true);
});

test('href keeps www when the live domain has it', () => {
  const from = member({ siteKey: 'from-www', salesClientId: 'c-from-www', businessName: 'Fra AS', industry: 'elektriker', town: 'Nordvik', domain: 'fra.example' });
  const live = member({ siteKey: 'live-www', salesClientId: 'c-live-www', businessName: 'Live AS', industry: 'bakeri', town: 'Nordvik', domain: 'www.livebakeri.example' });
  const page = net.pageLinksFor('from-www', {
    members: [from, live],
    graph: { edges: [{ from: 'from-www', to: 'live-www', anchor: 'Live AS' }] },
    now: atWeek(0),
  });
  assert.deepEqual(page.links.map((link) => link.href), ['https://www.livebakeri.example/']);
});

test('the probe refuses an off-host redirect before following it', async () => {
  const target = member({ siteKey: 'probe', salesClientId: 'c-probe', businessName: 'Probe AS', industry: 'bakeri', town: 'Nordvik', domain: 'probe.example' });
  let options;
  await net.probeMemberTarget(target, {
    fetchImpl: async (_url, opts) => {
      options = opts;
      return { ok: true, url: 'https://probe.example/', redirects: [] };
    },
  });
  assert.equal(options.acceptRedirect({ hostname: 'tracker.example' }), false);
  assert.equal(options.acceptRedirect({ hostname: 'www.probe.example' }), true);
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/off-host') {
      res.writeHead(302, { location: `http://tracker.test:${server.address().port}/landed-off` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const refused = await safeFetch(`http://public.test:${port}/off-host`, {
      lookup: async (host) => {
        if (host === 'public.test' || host === 'tracker.test') return [{ address: '127.0.0.1', family: 4 }];
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      },
      allowAddresses: ['127.0.0.1'],
      timeoutMs: 2000,
      maxRedirects: 2,
      acceptRedirect: (next) => next.hostname === 'public.test',
    });
    assert.equal(refused.ok, false);
    assert.equal(seen.includes('/landed-off'), false);
    assert.equal(seen.filter((url) => url === '/off-host').length, 1);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('a test site or test client is not a member unless that client is a pilot', async () => {
  const settings = await import('../data/automation-settings.js');
  const site = { site_key: 'pilot-test', name: 'Pilot Test AS', domain: 'pilot-test.example', websitePlan: 'tier-2-seo', deliveryPhase: 'client', isTest: true };
  const client = { id: 'c-pilot-test', businessName: 'Pilot Test AS', industry: 'frisor', isTest: true, makerRun: liveGo };
  assert.equal(net.isMemberEligible(net.memberFromSite(site, client)), false);
  assert.equal(net.isMemberEligible(net.memberFromSite({ ...site, isTest: false }, client)), false);
  const current = settings.getAutomationSettings({ fresh: true });
  settings.saveAutomationSettings({ ...current, pilotClientIds: ['c-pilot-test'] }, { by: 'test' });
  settings.invalidateAutomationSettingsCache();
  try {
    assert.equal(net.isMemberEligible(net.memberFromSite(site, client)), true);
  } finally {
    const again = settings.getAutomationSettings({ fresh: true });
    settings.saveAutomationSettings({ ...again, pilotClientIds: [] }, { by: 'test' });
    settings.invalidateAutomationSettingsCache();
  }
});

test('an export leaves out the other client id', async () => {
  const store = net.createNetworkStore();
  await store.updateGlobal('linkNetwork', () => ({
    version: 1,
    killed: false,
    members: ['ex-a', 'ex-b'],
    edges: [{
      from: 'ex-a', to: 'ex-b', anchor: 'B AS', assignedAt: '2026-01-05T00:00:00.000Z',
      fromClientId: 'c-ex-a', toClientId: 'c-ex-b',
      fromHost: 'exa.example.invalid', toHost: 'exb.example.invalid',
    }],
    history: [{
      from: 'ex-b', to: 'ex-a', anchor: 'A AS', assignedAt: '2026-01-01T00:00:00.000Z', removedAt: '2026-01-02T00:00:00.000Z',
      fromClientId: 'c-ex-b', toClientId: 'c-ex-a',
      fromHost: 'exb.example.invalid', toHost: 'exa.example.invalid',
    }],
  }));
  const personal = await import('../lib/personal-data.js');
  const out = personal.getStore('link-network').export('c-ex-a', {});
  assert.equal(out.records.length, 2);
  const outboundRow = out.records.find((row) => row.from === 'ex-a');
  assert.equal(outboundRow.fromHost, 'exa.example.invalid');
  assert.equal(outboundRow.fromClientId, 'c-ex-a');
  assert.equal(Object.hasOwn(outboundRow, 'to'), false);
  assert.equal(Object.hasOwn(outboundRow, 'toHost'), false);
  assert.equal(Object.hasOwn(outboundRow, 'toClientId'), false);
  const inboundRow = out.records.find((row) => row.to === 'ex-a');
  assert.equal(inboundRow.toHost, 'exa.example.invalid');
  assert.equal(inboundRow.toClientId, 'c-ex-a');
  assert.equal(Object.hasOwn(inboundRow, 'from'), false);
  assert.equal(Object.hasOwn(inboundRow, 'fromHost'), false);
  assert.equal(Object.hasOwn(inboundRow, 'fromClientId'), false);
  const packed = JSON.stringify(out.records);
  assert.equal(packed.includes('c-ex-b'), false);
  assert.equal(packed.includes('ex-b'), false);
  assert.equal(packed.includes('exb.example.invalid'), false);
});

test('a privacy erase does not put back a kill switch that landed while it waited', async () => {
  const store = net.createNetworkStore();
  await store.updateGlobal('linkNetwork', () => ({
    version: 1,
    killed: false,
    builtAt: '2026-01-05T00:00:00.000Z',
    members: ['pd2-x', 'pd2-gone'],
    edges: [{ from: 'pd2-x', to: 'pd2-gone', anchor: 'Gone AS', assignedAt: '2026-01-05T00:00:00.000Z', fromClientId: 'c-pd2-x', toClientId: 'c-pd2-gone' }],
    history: [],
    killLog: [],
  }));
  const personal = await import('../lib/personal-data.js');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const inLock = new Promise((resolve) => { entered = resolve; });
  const killing = store.updateGlobal('linkNetwork', async (draft) => {
    entered();
    await gate;
    draft.killed = true;
    draft.killLog = [...(draft.killLog || []), { killed: true, by: 'ada', at: '2026-01-06T00:00:00.000Z' }];
    return draft;
  });
  await inLock;
  const erasing = personal.getStore('link-network').erase('c-pd2-gone', { dryRun: false, site: null, client: null });
  release();
  await Promise.all([killing, erasing]);
  const after = net.readNetwork(store);
  assert.equal(after.edges.some((edge) => edge.to === 'pd2-gone'), false);
  assert.equal(after.killed, true);
});

test('the admin list says when it is cut at 50', async () => {
  const { defaultAutomationSettings } = await import('../data/automation-settings.js');
  const settings = defaultAutomationSettings();
  settings.seo.linkNetwork = { enabled: true, mode: 'auto', paused: null };
  const hub = member({ siteKey: 'cut-hub', salesClientId: 'c-cut', businessName: 'Hub AS', industry: 'bakeri', town: 'Nordvik', domain: 'cuthub.example' });
  const targets = Array.from({ length: 51 }, (_, i) => member({
    siteKey: `cut-${i}`,
    salesClientId: `c-cut-${i}`,
    businessName: `Cut ${i} AS`,
    industry: 'rorlegger',
    town: 'Nordvik',
    domain: `cut${i}.example`,
  }));
  const graph = {
    killed: false,
    builtAt: '2026-01-05T00:00:00.000Z',
    members: [hub.siteKey, ...targets.map((row) => row.siteKey)],
    edges: targets.map((row) => ({ from: hub.siteKey, to: row.siteKey, anchor: row.businessName })),
    history: [],
  };
  const view = net.linkNetworkOverview({ settings, graph, members: [hub, ...targets] });
  assert.equal(view.links.length, 50);
  assert.equal(view.edges, 51);
  assert.equal(view.linksLimited, true);
});

test('region pairing stays in the code until a county is stored', () => {
  const source = readFileSync(new URL('../lib/seo-ops/link-network.js', import.meta.url), 'utf8');
  assert.match(source, /Region pairing is inactive until the SEO record carries a county/);
  assert.match(source, /regionsDiffer/);
  assert.match(source, /Nothing writes site\.ext\.linkNetwork, site\.unreachable or site\.cms\.unreachable/);
});

// CPU time of a fixed amount of hashing on this machine, so a busy host does not fail the bound.
function hashUnitMs() {
  const before = process.cpuUsage();
  for (let i = 0; i < 100000; i += 1) createHash('sha256').update(`unit|${i}|${i + 1}`).digest('hex');
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

function realisticMembers(count) {
  return Array.from({ length: count }, (_, i) => member({
    siteKey: `m-${String(i).padStart(4, '0')}`,
    salesClientId: `c-m-${i}`,
    businessName: `Medlem ${i} AS`,
    industry: `bransje ${i % 7}`,
    town: `by ${i % 11}`,
    domain: `medlem-${i}.example.invalid`,
  }));
}

test('three hundred realistic members rebuild inside a generous CPU bound', async () => {
  const rows = realisticMembers(300);
  const store = net.createNetworkStore();
  const unit = hashUnitMs();
  const before = process.cpuUsage();
  const graph = await net.rebuildStored(rows, { store, now: atWeek(0), probe: false });
  const used = process.cpuUsage(before);
  const cpuMs = (used.user + used.system) / 1000;
  // About 0.4 s on a quiet machine; the earlier pairing took 1.1 s and about 3 hash units.
  assert.ok(cpuMs < 1200, `used ${cpuMs}ms of CPU`);
  assert.ok(cpuMs < unit * 2.2, `used ${cpuMs}ms of CPU against ${unit}ms for 100000 hashes`);
  assert.equal(graph.members.length, 300);
  assert.ok(graph.edges.length > 0);
  assert.equal(graph.pending, undefined);
  assertCaps(graph, rows);
});

// The member list and the three-round rebuild below were run through the earlier implementation;
// these are the hashes of what it stored. The rebuild must keep producing the same graph.
function seededMembers(seed, count) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pick = (list) => list[Math.floor(next() * list.length)];
  const industries = ['bakeri', 'rørlegger', 'Elektriker', 'maler', 'snekker', 'Å-bygg', ''];
  const towns = ['Nordvik', 'Sørhavn', 'Østli', 'Vestby', 'nordvik', '', 'Fjell heim'];
  const regions = ['', '', 'fjord', 'fjord', 'hav'];
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const kind = next();
    let domain = `medlem-${i}.example.invalid`;
    if (kind < 0.05) domain = `www.www.medlem-${i}.example.invalid`;
    else if (kind < 0.1) domain = `www.medlem-${i}.example.invalid`;
    else if (kind < 0.13) domain = `medlem-${i % 7}.example.invalid`;
    out.push({
      hasLinkNetwork: true,
      siteKey: `m-${String(i).padStart(4, '0')}`,
      salesClientId: next() < 0.08 ? `c-shared-${i % 5}` : `c-${i}`,
      businessName: `Medlem ${i} AS`,
      industry: pick(industries),
      town: pick(towns),
      region: pick(regions),
      domain,
      orgNumber: next() < 0.06 ? `99900${i % 4}` : '',
      cancelled: next() < 0.03,
    });
  }
  return out;
}

test('the rebuild keeps producing the same edges as before the speed-up', () => {
  const at = new Date('2026-03-02T00:00:00.000Z');
  const hashOf = (graph) => createHash('sha256').update(JSON.stringify(graph)).digest('hex').slice(0, 16);
  const expected = [
    [7, 60, 'ab36464a7934f191', 'bc996375093d9b36', '4fa518dddf7c3fe9', 203],
    [21, 140, 'ff9104bd20af5b81', '6865015b1be92409', '79ba48a9c84b4a97', 513],
    [33, 220, '9f716002196fbb20', 'bd64c600795ac7cc', 'f668b9b75e14e675', 787],
  ];
  for (const [seed, count, first, second, third, firstEdges] of expected) {
    const one = net.rebuildAssignment(seededMembers(seed, count), null, { now: at });
    assert.equal(one.edges.length, firstEdges);
    assert.equal(hashOf(one), first, `seed ${seed} first build`);
    const two = net.rebuildAssignment(seededMembers(seed, count + 12).filter((_, i) => i % 11 !== 3), one, { now: new Date(at.getTime() + 8 * DAY) });
    assert.equal(hashOf(two), second, `seed ${seed} second build`);
    const three = net.rebuildAssignment(seededMembers(seed + 1000, count + 5), two, { now: new Date(at.getTime() + 20 * DAY) });
    assert.equal(hashOf(three), third, `seed ${seed} third build`);
  }
});

test('a thousand realistic members rebuild inside a generous CPU bound', () => {
  const rows = realisticMembers(1000);
  const unit = hashUnitMs();
  const before = process.cpuUsage();
  const graph = net.rebuildAssignment(rows, null, { now: atWeek(0) });
  const used = process.cpuUsage(before);
  const cpuMs = (used.user + used.system) / 1000;
  // About 2.5 s on a quiet machine; the earlier pairing took 7.8 s and about 22 hash units.
  assert.ok(cpuMs < 8500, `used ${cpuMs}ms of CPU`);
  assert.ok(cpuMs < unit * 12, `used ${cpuMs}ms of CPU against ${unit}ms for 100000 hashes`);
  assert.equal(graph.members.length, 1000);
  assert.ok(graph.edges.length > 4000);
});

test('rebuilds of two stores do not wait for each other', async () => {
  const rows = [
    member({ siteKey: 'two-a', salesClientId: 'c-two-a', businessName: 'Two A AS', industry: 'bakeri', town: 'Nordvik', domain: 'two-a.example.invalid' }),
    member({ siteKey: 'two-b', salesClientId: 'c-two-b', businessName: 'Two B AS', industry: 'rorlegger', town: 'Nordvik', domain: 'two-b.example.invalid' }),
  ];
  const otherDir = mkdtempSync(join(tmpdir(), 'asoldi-link-two-stores-'));
  try {
    const { createSeoOpsStore } = await import('../lib/seo-ops/store.js');
    const first = createSeoOpsStore();
    const second = createSeoOpsStore({ dataDir: otherDir });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let open;
    const entered = new Promise((resolve) => { open = resolve; });
    const held = net.rebuildStored(rows, {
      store: first,
      now: atWeek(0),
      probe: async () => { open(); await gate; return true; },
    });
    await entered;
    assert.equal(net.linkNetworkRebuildPending(first), true);
    assert.equal(net.linkNetworkRebuildPending(second), false);
    const other = await net.rebuildStored(rows, { store: second, now: atWeek(0), probe: false });
    assert.equal(other.pending, undefined);
    assert.equal(other.members.length, 2);
    const again = await net.rebuildStored(rows, { store: first, now: atWeek(0), probe: false });
    assert.equal(again.pending, true);
    release();
    const done = await held;
    assert.equal(done.members.length, 2);
    assert.equal(net.linkNetworkRebuildPending(first), false);
  } finally {
    rmSync(otherDir, { recursive: true, force: true });
  }
});

test('a probe answers true or false in every case, and an object answer still counts', async () => {
  const target = member({ siteKey: 'bool', salesClientId: 'c-bool', businessName: 'Bool AS', industry: 'bakeri', town: 'Nordvik', domain: 'bool.example.invalid' });
  assert.equal(await net.probeMemberTarget({ siteKey: 'nohost' }), false);
  assert.equal(await net.probeMemberTarget(target, { fetchImpl: async () => { throw new Error('down'); } }), false);
  assert.equal(await net.probeMemberTarget(target, { fetchImpl: async () => ({ ok: true, url: 'https://bool.example.invalid/' }) }), true);
  const other = member({ siteKey: 'bool-b', salesClientId: 'c-bool-b', businessName: 'Bool B AS', industry: 'rorlegger', town: 'Nordvik', domain: 'bool-b.example.invalid' });
  const out = await net.excludeUnprobed([target, other], {
    probe: async (row) => (row.siteKey === 'bool' ? { ok: true } : { ok: false, reason: 'safe-mode' }),
  });
  assert.equal(out[0].unreachable, false);
  assert.equal(out[1].unreachable, true);
});

test('a tick does not start a second rebuild while one is running', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let open;
  const entered = new Promise((resolve) => { open = resolve; });
  const rows = [
    member({ siteKey: 'fly-a', salesClientId: 'c-fly-a', businessName: 'Fly A AS', industry: 'bakeri', town: 'Nordvik', domain: 'fly-a.example.invalid' }),
    member({ siteKey: 'fly-b', salesClientId: 'c-fly-b', businessName: 'Fly B AS', industry: 'rorlegger', town: 'Nordvik', domain: 'fly-b.example.invalid' }),
  ];
  const store = net.createNetworkStore();
  const settings = await import('../data/automation-settings.js');
  const current = settings.getAutomationSettings({ fresh: true });
  settings.saveAutomationSettings({
    ...current,
    seo: { ...current.seo, linkNetwork: { enabled: true, mode: 'auto', paused: null } },
  }, { by: 'test' });
  settings.invalidateAutomationSettingsCache();
  let probes = 0;
  const first = net.rebuildStored(rows, {
    store,
    now: atWeek(8),
    probe: async () => {
      probes += 1;
      open();
      await gate;
      return true;
    },
  });
  try {
    await entered;
    const tick = await net.runLinkNetworkTick({
      store,
      now: atWeek(9),
      members: rows,
      probe: async () => {
        probes += 1;
        throw new Error('second rebuild');
      },
    });
    assert.equal(tick.ran, false);
    assert.equal(tick.reason, 'in-flight');
    assert.equal(probes, rows.length);
  } finally {
    release();
    await first;
    const again = settings.getAutomationSettings({ fresh: true });
    settings.saveAutomationSettings({
      ...again,
      seo: { ...again.seo, linkNetwork: { enabled: false, mode: 'shadow', paused: null } },
    }, { by: 'test' });
    settings.invalidateAutomationSettingsCache();
  }
});

test('a probe in safe mode does not fetch', async () => {
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  try {
    let called = false;
    const result = await net.probeMemberTarget(
      member({ siteKey: 'safe-probe', salesClientId: 'c-safe', businessName: 'Safe AS', industry: 'bakeri', town: 'Nordvik', domain: 'safe-probe.example.invalid' }),
      { fetchImpl: async () => { called = true; return { ok: true, url: 'https://safe-probe.example.invalid/' }; } },
    );
    assert.equal(result, false);
    assert.equal(called, false);
  } finally {
    safeMode.resetSafeModeForTests();
  }
});

async function setLinkNetworkSwitch(node) {
  const settings = await import('../data/automation-settings.js');
  const current = settings.getAutomationSettings({ fresh: true });
  settings.saveAutomationSettings({ ...current, seo: { ...current.seo, linkNetwork: node } }, { by: 'test' });
  settings.invalidateAutomationSettingsCache();
}

/** A store that counts every call, a probe that counts calls, and a member list that counts every touch. */
function untouchedTickParts() {
  const calls = { store: [], probe: 0, members: 0 };
  const store = {
    readGlobal(name) { calls.store.push(`read:${name}`); return null; },
    updateGlobal(name) { calls.store.push(`write:${name}`); return null; },
    readSettings() { calls.store.push('settings'); return null; },
  };
  const members = new Proxy([], {
    get(target, key, receiver) { calls.members += 1; return Reflect.get(target, key, receiver); },
  });
  const probe = async () => { calls.probe += 1; return true; };
  return { calls, store, members, probe };
}

test('a tick with the switch off does nothing and writes nothing', async () => {
  await setLinkNetworkSwitch({ enabled: false, mode: 'shadow', paused: null });
  const { calls, store, members, probe } = untouchedTickParts();
  const result = await net.runLinkNetworkTick({ store, now: atWeek(60), members, probe });
  assert.deepEqual(result, { ran: false, reason: 'off' });
  assert.equal(calls.probe, 0);
  assert.equal(calls.members, 0);
  assert.deepEqual(calls.store, []);
});

test('a tick with the switch paused does nothing and writes nothing', async () => {
  await setLinkNetworkSwitch({ enabled: true, mode: 'auto', paused: { reason: 'checking' } });
  try {
    const { calls, store, members, probe } = untouchedTickParts();
    const result = await net.runLinkNetworkTick({ store, now: atWeek(60), members, probe });
    assert.deepEqual(result, { ran: false, reason: 'paused' });
    assert.equal(calls.probe, 0);
    assert.equal(calls.members, 0);
    assert.deepEqual(calls.store, []);
  } finally {
    await setLinkNetworkSwitch({ enabled: false, mode: 'shadow', paused: null });
  }
});

test('a tick in safe mode does nothing even with the switch on', async () => {
  await setLinkNetworkSwitch({ enabled: true, mode: 'auto', paused: null });
  safeMode.installSafeMode({ env: { HUB_SAFE_MODE: '1' }, dataDir, log: null, egress: false });
  try {
    const { calls, store, members, probe } = untouchedTickParts();
    const result = await net.runLinkNetworkTick({ store, now: atWeek(60), members, probe });
    assert.deepEqual(result, { ran: false, reason: 'safe-mode' });
    assert.equal(calls.probe, 0);
    assert.equal(calls.members, 0);
    assert.deepEqual(calls.store, []);
  } finally {
    safeMode.resetSafeModeForTests();
    await setLinkNetworkSwitch({ enabled: false, mode: 'shadow', paused: null });
  }
});

test('erase removes a client named only in a stamped backup', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-only-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    const live = join(other, 'seo-ops', 'link-network.json');
    writeFileSync(live, JSON.stringify({ version: 1, killed: false, members: ['holm'], edges: [], history: [] }));
    const backups = join(other, 'backups');
    mkdirSync(backups);
    const stamp = 'seo-ops__link-network.json.2026-01-05T00-00-00-000Z.json';
    const backupFile = join(backups, stamp);
    writeFileSync(backupFile, `${JSON.stringify({
      version: 1,
      members: ['bakke', 'holm', 'vik'],
      edges: [
        {
          from: 'holm', to: 'bakke', anchor: 'Bakke AS', assignedAt: '2026-01-05T00:00:00.000Z',
          fromClientId: 'c-holm', toClientId: 'c-only-backup',
          fromHost: 'holm.example.invalid', toHost: 'bakke.example.invalid',
        },
        {
          from: 'holm', to: 'vik', anchor: 'Vik AS', assignedAt: '2026-01-05T00:00:00.000Z',
          fromClientId: 'c-holm', toClientId: 'c-vik',
          fromHost: 'holm.example.invalid', toHost: 'vik.example.invalid',
        },
      ],
      history: [],
    })}\n`);
    const personal = await import('../lib/personal-data.js');
    const row = personal.getStore('link-network');
    const ctx = { dataDir: other, site: null, client: null };
    const plan = await row.erase('c-only-backup', { ...ctx, dryRun: true });
    assert.equal(plan.action, 'delete');
    assert.ok(plan.records >= 1);
    assert.ok(plan.files.some((file) => String(file).includes(stamp)));
    assert.equal(readFileSync(backupFile, 'utf8').includes('c-only-backup'), true);
    const out = await row.erase('c-only-backup', { ...ctx, dryRun: false });
    assert.equal(out.action, 'delete');
    assert.ok(out.records >= 1);
    const raw = readFileSync(backupFile, 'utf8');
    assert.equal(raw.includes('c-only-backup'), false);
    assert.equal(raw.includes('c-holm'), true);
    assert.equal(readFileSync(live, 'utf8').includes('c-only-backup'), false);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('erase reads backups from backupDir ahead of the data directory', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-dir-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-elsewhere-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    writeFileSync(join(other, 'seo-ops', 'link-network.json'), JSON.stringify({ version: 1, members: [], edges: [], history: [] }));
    mkdirSync(join(other, 'backups'));
    const ignored = join(other, 'backups', 'seo-ops__link-network.json.2026-01-01T00-00-00-000Z.json');
    writeFileSync(ignored, JSON.stringify({
      edges: [{ from: 'a', to: 'b', fromClientId: 'c-dir', toClientId: 'c-peer', fromHost: 'a.example.invalid', toHost: 'b.example.invalid' }],
    }));
    const stamp = 'seo-ops__link-network.json.2026-02-02T00-00-00-000Z.json';
    const chosen = join(elsewhere, stamp);
    writeFileSync(chosen, JSON.stringify({
      edges: [{ from: 'a', to: 'b', fromClientId: 'c-chosen', toClientId: 'c-peer', fromHost: 'a.example.invalid', toHost: 'b.example.invalid' }],
    }));
    const personal = await import('../lib/personal-data.js');
    const out = await personal.getStore('link-network').erase('c-chosen', {
      dryRun: false,
      dataDir: other,
      backupDir: elsewhere,
      site: null,
      client: null,
    });
    assert.equal(out.action, 'delete');
    assert.equal(readFileSync(chosen, 'utf8').includes('c-chosen'), false);
    assert.equal(readFileSync(ignored, 'utf8').includes('c-dir'), true);
  } finally {
    rmSync(other, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('a backup directory that cannot be listed leaves the erase incomplete', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-unlistable-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    writeFileSync(join(other, 'seo-ops', 'link-network.json'), JSON.stringify({ version: 1, members: [], edges: [], history: [] }));
    const backupFile = join(other, 'not-a-directory');
    writeFileSync(backupFile, 'leave-this');
    const personal = await import('../lib/personal-data.js');
    const out = await personal.getStore('link-network').erase('c-unlist', {
      dryRun: false,
      dataDir: other,
      backupDir: backupFile,
      site: null,
      client: null,
    });
    assert.equal(out.error, 'unreadable');
    assert.equal(out.reason, 'unreadable');
    assert.equal(out.action, 'hold');
    assert.equal(readFileSync(backupFile, 'utf8'), 'leave-this');
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('a backup file that cannot be read leaves the erase incomplete', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-unreadable-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    writeFileSync(join(other, 'seo-ops', 'link-network.json'), JSON.stringify({ version: 1, members: [], edges: [], history: [] }));
    const backups = join(other, 'backups');
    const name = 'seo-ops__link-network.json.2026-03-03T00-00-00-000Z.json';
    mkdirSync(join(backups, name), { recursive: true });
    const personal = await import('../lib/personal-data.js');
    const out = await personal.getStore('link-network').erase('c-unreadable', {
      dryRun: false,
      dataDir: other,
      site: null,
      client: null,
    });
    assert.equal(out.error, 'unreadable');
    assert.equal(out.reason, 'unreadable');
    assert.equal(out.action, 'hold');
    assert.equal(existsSync(join(backups, name)), true);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('an unparseable backup that names the client is kept and the erase is incomplete', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-garbled-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    writeFileSync(join(other, 'seo-ops', 'link-network.json'), JSON.stringify({ version: 1, members: [], edges: [], history: [] }));
    const backups = join(other, 'backups');
    mkdirSync(backups);
    const name = 'seo-ops__link-network.json.2026-04-04T00-00-00-000Z.json';
    const full = join(backups, name);
    const raw = '{"edges":[{"toClientId":"c-garbled"';
    writeFileSync(full, raw);
    const personal = await import('../lib/personal-data.js');
    const row = personal.getStore('link-network');
    const ctx = { dataDir: other, site: null, client: null };
    const plan = await row.erase('c-garbled', { ...ctx, dryRun: true });
    assert.equal(plan.error, 'unreadable');
    assert.equal(readFileSync(full, 'utf8'), raw);
    const out = await row.erase('c-garbled', { ...ctx, dryRun: false });
    assert.equal(out.error, 'unreadable');
    assert.equal(out.reason, 'unreadable');
    assert.notEqual(out.action, 'none');
    assert.equal(readFileSync(full, 'utf8'), raw);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('any unparseable backup leaves the erase incomplete, even without the client id in it', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-truncated-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    writeFileSync(join(other, 'seo-ops', 'link-network.json'), JSON.stringify({ version: 1, members: [], edges: [], history: [] }));
    const backups = join(other, 'backups');
    mkdirSync(backups);
    const name = 'seo-ops__link-network.json.2026-05-05T00-00-00-000Z.json';
    const full = join(backups, name);
    const raw = '{"edges":[{"from":"site-x","fromHost":"truncated.example.invalid","to":"si';
    writeFileSync(full, raw);
    const personal = await import('../lib/personal-data.js');
    const row = personal.getStore('link-network');
    const ctx = { dataDir: other, site: null, client: null };
    const plan = await row.erase('c-truncated', { ...ctx, dryRun: true });
    assert.equal(plan.error, 'unreadable');
    const out = await row.erase('c-truncated', { ...ctx, dryRun: false });
    assert.equal(out.error, 'unreadable');
    assert.equal(out.reason, 'unreadable');
    assert.notEqual(out.action, 'none');
    assert.equal(readFileSync(full, 'utf8'), raw);
    assert.deepEqual(readdirSync(backups), [name]);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test('a backup is deleted only when it still names the client, and a short id matches exact fields only', async () => {
  const other = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-named-'));
  try {
    mkdirSync(join(other, 'seo-ops'), { recursive: true });
    writeFileSync(join(other, 'seo-ops', 'link-network.json'), JSON.stringify({ version: 1, members: [], edges: [], history: [] }));
    const backups = join(other, 'backups');
    mkdirSync(backups);
    const stamp = (n) => `seo-ops__link-network.json.2026-06-0${n}T00-00-00-000Z.json`;
    // Another client's graph that only has the short id as part of a business name and a host.
    const bystander = {
      version: 1,
      members: ['site-p', 'site-q'],
      edges: [{ from: 'site-p', to: 'site-q', anchor: '"c1" Bakeri', fromClientId: 'c-p', toClientId: 'c-q', fromHost: 'c1.example.invalid', toHost: 'q.example.invalid' }],
      history: [],
    };
    // The client's own row, plus a leftover in a field the scrub does not walk.
    const own = {
      version: 1,
      members: ['site-p', 'site-own'],
      edges: [{ from: 'site-p', to: 'site-own', anchor: 'Own', fromClientId: 'c-p', toClientId: 'c1', fromHost: 'p.example.invalid', toHost: 'own.example.invalid' }],
      history: [],
    };
    writeFileSync(join(backups, stamp(1)), JSON.stringify(bystander));
    writeFileSync(join(backups, stamp(2)), `${JSON.stringify(own)}\n`);
    const personal = await import('../lib/personal-data.js');
    const row = personal.getStore('link-network');
    const out = await row.erase('c1', { dataDir: other, dryRun: false, site: null, client: null });
    assert.notEqual(out.error, 'unreadable');
    assert.deepEqual(JSON.parse(readFileSync(join(backups, stamp(1)), 'utf8')), bystander);
    const kept = JSON.parse(readFileSync(join(backups, stamp(2)), 'utf8'));
    assert.equal(kept.edges.length, 0);
    assert.deepEqual(kept.members, ['site-p']);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

async function eraseBackups(files, id) {
  const base = mkdtempSync(join(tmpdir(), 'asoldi-link-backup-left-'));
  try {
    mkdirSync(join(base, 'seo-ops'), { recursive: true });
    writeFileSync(join(base, 'seo-ops', 'link-network.json'), JSON.stringify({ version: 1, members: [], edges: [], history: [] }));
    const backups = join(base, 'backups');
    mkdirSync(backups);
    for (const [stamp, content] of Object.entries(files)) {
      writeFileSync(join(backups, `seo-ops__link-network.json.${stamp}.json`), typeof content === 'string' ? content : JSON.stringify(content));
    }
    const personal = await import('../lib/personal-data.js');
    const out = await personal.getStore('link-network').erase(id, { dataDir: base, dryRun: false, site: null, client: null });
    const left = Object.fromEntries(readdirSync(backups).map((name) => [name, readFileSync(join(backups, name), 'utf8')]));
    return { out, left };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function backupEdge(extra = {}) {
  return {
    from: 'site-p', to: 'site-q', anchor: 'A', fromClientId: 'c-p', toClientId: 'c-q',
    fromHost: 'p.example.invalid', toHost: 'q.example.invalid', ...extra,
  };
}

function noBackupHoldsId(left, id) {
  return Object.values(left).every((text) => !text.includes(JSON.stringify(id)));
}

test('a backup that still holds the id deep inside another field does not survive the erase', async () => {
  let deep = 'c-secret-1';
  for (let i = 0; i < 10; i += 1) deep = { inner: deep };
  const matching = { version: 1, members: ['site-p', 'site-own'], edges: [backupEdge({ to: 'site-own', toClientId: 'c-secret-1' })], history: [], extra: deep };
  const unmatched = { version: 1, members: ['site-p', 'site-q'], edges: [backupEdge()], history: [], extra: deep };
  const { out, left } = await eraseBackups({ a: matching, b: unmatched }, 'c-secret-1');
  assert.equal(out.action, 'delete');
  assert.ok(noBackupHoldsId(left, 'c-secret-1'), 'the id is still in a backup');
});

test('a backup that holds the id as an object key does not survive the erase', async () => {
  const doc = { version: 1, members: ['site-p', 'site-own'], edges: [backupEdge({ to: 'site-own', toClientId: 'c-secret-1' })], history: [], note: { 'c-secret-1': 1 } };
  const { out, left } = await eraseBackups({ a: doc }, 'c-secret-1');
  assert.equal(out.action, 'delete');
  assert.ok(noBackupHoldsId(left, 'c-secret-1'), 'the id is still in a backup');
});

test('a short id left in the switch log does not survive the erase', async () => {
  const doc = {
    version: 1, members: ['site-p', 'site-own'],
    edges: [backupEdge({ to: 'site-own', toClientId: 'c1' })], history: [],
    killLog: [{ by: 'c1', at: '2026-01-01T00:00:00.000Z', killed: true }],
  };
  const { out, left } = await eraseBackups({ a: doc }, 'c1');
  assert.equal(out.action, 'delete');
  assert.ok(noBackupHoldsId(left, 'c1'), 'the id is still in a backup');
});

test('a backup that only names a longer id is kept when a shorter id is erased', async () => {
  const doc = { version: 1, members: ['site-p', 'site-q'], edges: [backupEdge({ toClientId: 'c-secret-12' })], history: [] };
  const { out, left } = await eraseBackups({ 'substr-bystander': doc }, 'c-secret-1');
  assert.equal(out.action, 'none');
  assert.equal(out.error, undefined);
  assert.deepEqual(JSON.parse(Object.values(left)[0]), doc);
});

test('a rebuild with a store that is not an object uses the default store and clears the pending flag', async () => {
  for (const bad of ['x', 5, true]) {
    const graph = await net.rebuildStored([], { store: bad, probe: false, now: atWeek(0) });
    assert.deepEqual(graph.members, [], `store ${String(bad)}`);
    assert.equal(net.linkNetworkRebuildPending(), false, `store ${String(bad)}`);
  }
});

test('a member list past the cap is refused and the stored graph stays', async () => {
  const store = net.createNetworkStore();
  const rows = realisticMembers(40);
  const kept = await net.rebuildStored(rows, { store, now: atWeek(0), probe: false });
  await assert.rejects(
    net.rebuildStored(realisticMembers(41), { store, now: atWeek(1), probe: false, maxMembers: 40 }),
    (error) => error.code === 'too-many-members',
  );
  assert.equal(net.linkNetworkRebuildPending(store), false);
  assert.equal(net.linkNetworkRebuildPending(), false);
  assert.deepEqual(net.readNetwork(store).edges, kept.edges);
  assert.ok(Number.isInteger(net.MAX_REBUILD_MEMBERS) && net.MAX_REBUILD_MEMBERS >= 1000);
});
