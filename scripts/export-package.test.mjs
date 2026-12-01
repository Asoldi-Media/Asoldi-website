// Export package builder: the zip holds the rendered site, the CMS data as JSON and CSV and the media,
// no CMS server code, only the client's own records, and its listing equals the manifest.
// Synthetic data only (scripts/fixtures/export-package-shop.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import {
  buildExportPackage, verifyExportPackage, toCsv, customersCsv, safeZipPath, isServerCodePath,
  CONSENT_EVIDENCE_COLUMNS, DATA_SECTIONS, EXPORT_MANIFEST_KIND,
} from '../lib/export-package.js';
import { syntheticShop, OTHER_CLIENT } from './fixtures/export-package-shop.mjs';

const NOW = Date.parse('2026-11-21T12:00:00Z');

function build(extra = {}) {
  const shop = syntheticShop();
  return { shop, pkg: buildExportPackage({ clientId: shop.clientId, site: shop.site, cms: shop.cms, media: shop.media, now: NOW, ...extra }) };
}

test('the zip holds site, media and every data section as JSON and CSV, counts equal the fixture', () => {
  const { shop, pkg } = build();
  const names = new Set(new AdmZip(pkg.zip).getEntries().map((e) => e.entryName));
  assert.ok(names.has('manifest.json'));
  for (const s of DATA_SECTIONS) {
    assert.ok(names.has(`data/${s}.json`), s);
    assert.ok(names.has(`data/${s}.csv`), s);
  }
  assert.equal(pkg.manifest.kind, EXPORT_MANIFEST_KIND);
  assert.equal(pkg.manifest.counts.siteFiles, shop.site.length);
  assert.equal(pkg.manifest.counts.mediaFiles, shop.media.length);
  assert.equal(pkg.manifest.counts.products, 2);
  assert.equal(pkg.manifest.counts.customers, 2);
  assert.equal(pkg.manifest.counts.consent, 1);
  assert.equal(pkg.manifest.createdAt, '2026-11-21T12:00:00.000Z');
  assert.ok(pkg.manifest.files.length > 0);
  assert.deepEqual(verifyExportPackage(pkg.zip, pkg.manifest).ok, true);
});

test('another client record is found 0 times; a planted server file is refused and a planted extra zip entry is found exactly once', () => {
  const shop = syntheticShop();
  const pkg = buildExportPackage({ clientId: shop.clientId, site: [...shop.site, shop.plantedServerFile], cms: shop.cms, media: shop.media, now: NOW });
  const zip = new AdmZip(pkg.zip);
  const all = zip.getEntries().map((e) => e.getData().toString('utf8')).join('\n');
  assert.equal(all.split('other@example.com').length - 1, 0);
  assert.equal(all.split(OTHER_CLIENT).length - 1, 0);
  assert.deepEqual(pkg.manifest.refused, ['site/server/capabilities.js']);
  assert.equal(verifyExportPackage(pkg.zip, pkg.manifest).serverFiles.length, 0);
  // negative control: a server file added behind the builder's back is found exactly once
  zip.addFile('site/server/capabilities.js', Buffer.from('x'));
  const found = verifyExportPackage(zip.toBuffer(), pkg.manifest);
  assert.equal(found.ok, false);
  assert.deepEqual(found.extra, ['site/server/capabilities.js']);
  assert.deepEqual(found.serverFiles, ['site/server/capabilities.js']);
});

test('a missing file and a changed file are reported', () => {
  const { pkg } = build();
  const zip = new AdmZip(pkg.zip);
  zip.deleteFile('media/logo.png');
  zip.updateFile('site/index.html', Buffer.from('changed'));
  const r = verifyExportPackage(zip.toBuffer(), pkg.manifest);
  assert.deepEqual(r.missing, ['media/logo.png']);
  assert.deepEqual(r.mismatched, ['site/index.html']);
  assert.equal(r.ok, false);
});

test('the customers CSV carries the consent evidence columns and their values', () => {
  const { shop } = build();
  const csv = customersCsv(shop.cms.customers.filter((c) => !c.clientId));
  const header = csv.split('\r\n')[0].split(',');
  for (const c of CONSENT_EVIDENCE_COLUMNS) assert.ok(header.includes(c), c);
  assert.match(csv, /checkout-form,Jeg vil motta nyhetsbrev,2026-09-30T09:01:00Z,confirmed/);
});

test('CSV quoting and formula guard', () => {
  const csv = toCsv(['a', 'b'], [{ a: 'x,"y"', b: '=SUM(A1)' }, { a: 'line\nbreak', b: null }]);
  assert.equal(csv, [`a,b`, `"x,""y""",'=SUM(A1)`, `"line\nbreak",`, ``].join("\r\n"));
});

test('CSV keeps phone numbers and negative numbers, and still guards formulas', () => {
  const csv = toCsv(['a'], [{ a: '+4790000000' }, { a: '-12.50' }, { a: '+cmd|x' }, { a: '@SUM(1)' }]);
  assert.equal(csv, ['a', '+4790000000', '-12.50', "'+cmd|x", "'@SUM(1)", ''].join('\r\n'));
});

test('a rendered page under a folder named server stays; the root server folder and env files do not', () => {
  assert.ok(!isServerCodePath('it-tjenester/server/index.html') && !isServerCodePath('.environment/x.html') && !isServerCodePath('about.environment.html'));
  assert.ok(isServerCodePath('server/index.js') && isServerCodePath('.env') && isServerCodePath('a/.env.local') && isServerCodePath('cms.site.json') && isServerCodePath('a/node_modules/x'));
});

test('paths: dot segments, drives and server code never enter the zip', () => {
  assert.equal(safeZipPath('../x'), '');
  assert.equal(safeZipPath('C:/x'), '');
  assert.equal(safeZipPath('/a//b'), '');
  assert.equal(safeZipPath('a\\b.html'), 'a/b.html');
  assert.ok(isServerCodePath('server/x.js') && isServerCodePath('a/node_modules/b') && isServerCodePath('.env.local'));
  assert.ok(!isServerCodePath('servers.html'));
  const pkg = buildExportPackage({ clientId: 'c', now: NOW, site: [{ path: '../evil.html', content: 'x' }, { path: '.env', content: 's' }, { path: 'ok.html', content: 'ok' }] });
  assert.deepEqual(pkg.manifest.refused, ['site/../evil.html', 'site/.env']);
  assert.equal(pkg.manifest.counts.siteFiles, 1);
});

test('required inputs', () => {
  assert.throws(() => buildExportPackage({ now: NOW }), /clientId/);
  assert.throws(() => buildExportPackage({ clientId: 'c' }), /now/);
});

test('the same input gives the same manifest hashes', () => {
  assert.deepEqual(build().pkg.manifest, build().pkg.manifest);
});
