// Partner links between client sites: caps, no reciprocity inside 90 days, no same-industry
// same-town pair, business-name anchors, and a stable assignment when a member joins.
//
// Run: node --test scripts/seo-link-network.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  await Promise.all([
    net.rebuildStored(members, { now, store }),
    net.rebuildStored(members, { now, store }),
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
  const on = net.applyLinkNetworkSiteConfig(config, site, { settings, seoSettings, killed: false });
  assert.equal(on.linkNetwork.enabled, true);
  const other = net.applyLinkNetworkSiteConfig(config, { ...site, site_key: 'someone-else' }, { settings, seoSettings, killed: false });
  assert.equal(other.linkNetwork.enabled, false);
  const killed = net.applyLinkNetworkSiteConfig(config, site, { settings, seoSettings, killed: true });
  assert.equal(killed.linkNetwork.enabled, false);
  const cancelled = net.applyLinkNetworkSiteConfig(config, { ...site, deliveryPhase: 'cancelled' }, { settings, seoSettings, killed: false });
  assert.equal(cancelled.linkNetwork.enabled, false);
});
