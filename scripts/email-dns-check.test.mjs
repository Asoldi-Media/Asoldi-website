// Read-only sender DNS checks and the warmup cap. Resolvers are injected; write methods stay at 0 calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSenderDns, simulateWarmup, warmupCap } from '../lib/email-dns-check.js';

const DOMAIN = 'example.com';

function resolversFor(records, { error = false } = {}) {
  const calls = { read: 0, update: 0, set: 0, create: 0, delete: 0 };
  const take = (kind, name) => {
    calls.read += 1;
    if (error) throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
    const hit = records[`${kind} ${name}`];
    if (!hit) throw Object.assign(new Error('none'), { code: 'ENODATA' });
    return hit;
  };
  return {
    calls,
    resolveTxt: (name) => take('TXT', name),
    resolveCname: (name) => take('CNAME', name),
    update() { calls.update += 1; },
    set() { calls.set += 1; },
    create() { calls.create += 1; },
    delete() { calls.delete += 1; },
  };
}

function healthy(over = {}) {
  return {
    [`TXT ${DOMAIN}`]: [['v=spf1 include:spf.brevo.com -all']],
    [`CNAME brevo1._domainkey.${DOMAIN}`]: ['b1.example.net'],
    [`CNAME brevo2._domainkey.${DOMAIN}`]: ['b2.example.net'],
    [`TXT _dmarc.${DOMAIN}`]: [['v=DMARC1; p=reject']],
    ...over,
  };
}

function statuses(result) {
  return Object.fromEntries(result.checks.map((row) => [row.id, row.status]));
}

function assertReadsOnly(dns) {
  assert.equal(dns.calls.update, 0);
  assert.equal(dns.calls.set, 0);
  assert.equal(dns.calls.create, 0);
  assert.equal(dns.calls.delete, 0);
  assert.ok(dns.calls.read > 0);
}

test('SPF without the Brevo include fails; the other checks can still pass', async () => {
  const dns = resolversFor(healthy({ [`TXT ${DOMAIN}`]: [['v=spf1 ip4:192.0.2.1 -all']] }));
  const result = await checkSenderDns({ domain: DOMAIN, resolvers: dns });
  assert.deepEqual(statuses(result), { spf: 'fail', dkim: 'pass', dmarc: 'pass', alignment: 'pass' });
  assert.equal(result.checks.find((row) => row.id === 'spf').detail, 'missing_brevo_include');
  assert.equal(result.status, 'fail');
  assert.equal(result.readOnly, true);
  assertReadsOnly(dns);
});

test('DKIM missing fails when neither selector has a CNAME or TXT', async () => {
  const records = healthy();
  delete records[`CNAME brevo1._domainkey.${DOMAIN}`];
  delete records[`CNAME brevo2._domainkey.${DOMAIN}`];
  const dns = resolversFor(records);
  const result = await checkSenderDns({ domain: DOMAIN, resolvers: dns });
  assert.deepEqual(statuses(result), { spf: 'pass', dkim: 'fail', dmarc: 'pass', alignment: 'pass' });
  assert.equal(result.checks.find((row) => row.id === 'dkim').detail, 'missing');
  assert.equal(result.status, 'fail');
  assertReadsOnly(dns);
});

test('DMARC p=none is a warning and the worst check sets the overall status', async () => {
  const dns = resolversFor(healthy({ [`TXT _dmarc.${DOMAIN}`]: [['v=DMARC1; p=none']] }));
  const result = await checkSenderDns({ domain: DOMAIN, resolvers: dns });
  assert.deepEqual(statuses(result), { spf: 'pass', dkim: 'pass', dmarc: 'warn', alignment: 'pass' });
  assert.equal(result.checks.find((row) => row.id === 'dmarc').detail, 'p=none');
  assert.equal(result.status, 'warn');
  assertReadsOnly(dns);
});

test('a From domain that is not the checked domain or its subdomain fails alignment', async () => {
  const dns = resolversFor(healthy());
  const result = await checkSenderDns({ domain: DOMAIN, address: 'post@other.example', resolvers: dns });
  assert.deepEqual(statuses(result), { spf: 'pass', dkim: 'pass', dmarc: 'pass', alignment: 'fail' });
  assert.equal(result.checks.find((row) => row.id === 'alignment').detail, 'misaligned');
  assert.equal(result.status, 'fail');
  assertReadsOnly(dns);
});

test('a complete record set passes, including the default From address', async () => {
  const dns = resolversFor(healthy());
  const result = await checkSenderDns({ domain: 'Example.COM', resolvers: dns });
  assert.equal(result.domain, DOMAIN);
  assert.deepEqual(statuses(result), { spf: 'pass', dkim: 'pass', dmarc: 'pass', alignment: 'pass' });
  assert.equal(result.status, 'pass');
  assert.equal(result.readOnly, true);
  assert.equal(result.rejected, undefined);
  assertReadsOnly(dns);
});

test('a resolver error is lookup_error on each check and never throws', async () => {
  const dns = resolversFor({}, { error: true });
  const result = await checkSenderDns({ domain: DOMAIN, resolvers: dns });
  assert.deepEqual(statuses(result), { spf: 'fail', dkim: 'fail', dmarc: 'fail', alignment: 'fail' });
  assert.deepEqual(result.checks.map((row) => row.detail), ['lookup_error', 'lookup_error', 'lookup_error', 'lookup_error']);
  assert.equal(result.status, 'fail');
  assertReadsOnly(dns);
});

test('permissive all is a warning, one DKIM selector is a warning, strict subdomain alignment is a warning', async () => {
  const permissive = resolversFor(healthy({ [`TXT ${DOMAIN}`]: [['v=spf1 include:spf.brevo.com +all']] }));
  const plus = await checkSenderDns({ domain: DOMAIN, resolvers: permissive });
  assert.equal(plus.checks.find((row) => row.id === 'spf').status, 'warn');
  assertReadsOnly(permissive);
  const question = resolversFor(healthy({ [`TXT ${DOMAIN}`]: [['v=spf1 include:spf.brevo.com ?all']] }));
  assert.equal((await checkSenderDns({ domain: DOMAIN, resolvers: question })).checks.find((row) => row.id === 'spf').status, 'warn');
  assertReadsOnly(question);

  const partialRecords = healthy();
  delete partialRecords[`CNAME brevo2._domainkey.${DOMAIN}`];
  const partial = resolversFor(partialRecords);
  const one = await checkSenderDns({ domain: DOMAIN, resolvers: partial });
  assert.equal(one.checks.find((row) => row.id === 'dkim').status, 'warn');
  assertReadsOnly(partial);

  const strict = resolversFor(healthy({ [`TXT _dmarc.${DOMAIN}`]: [['v=DMARC1; p=quarantine; aspf=s']] }));
  const sub = await checkSenderDns({ domain: DOMAIN, address: 'kunder@mail.example.com', resolvers: strict });
  assert.equal(sub.checks.find((row) => row.id === 'alignment').status, 'warn');
  assert.equal(sub.checks.find((row) => row.id === 'dmarc').status, 'pass');
  const relaxed = resolversFor(healthy());
  const ok = await checkSenderDns({ domain: DOMAIN, address: 'kunder@mail.example.com', resolvers: relaxed });
  assert.equal(ok.checks.find((row) => row.id === 'alignment').status, 'pass');
  assertReadsOnly(strict);
  assertReadsOnly(relaxed);
});

test('NXDOMAIN is a missing record, and a bad domain is rejected before any lookup', async () => {
  const dns = resolversFor({});
  dns.resolveTxt = (name) => {
    dns.calls.read += 1;
    throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
  };
  const missing = await checkSenderDns({ domain: DOMAIN, resolvers: dns });
  assert.equal(missing.checks.find((row) => row.id === 'spf').detail, 'missing');
  assert.notEqual(missing.checks.find((row) => row.id === 'spf').detail, 'lookup_error');
  assertReadsOnly(dns);

  const idle = resolversFor(healthy());
  for (const bad of ['https://example.com/path', 'example.com/a', 'not a host', '', 'a'.repeat(254)]) {
    const rejected = await checkSenderDns({ domain: bad, resolvers: idle });
    assert.equal(rejected.rejected, true, bad);
    assert.equal(rejected.status, 'fail', bad);
  }
  assert.equal(idle.calls.read, 0);
  assert.equal(idle.calls.update + idle.calls.set + idle.calls.create + idle.calls.delete, 0);
});

test('warmup caps: day 1 is 50, days 2-7 are 100, days 8-14 are 200, day 15 has no cap', () => {
  assert.equal(warmupCap(1), 50);
  for (const day of [2, 7]) assert.equal(warmupCap(day), 100, `day ${day}`);
  for (const day of [8, 14]) assert.equal(warmupCap(day), 200, `day ${day}`);
  assert.equal(warmupCap(15), null);
  const start = Date.parse('2026-03-01T00:00:00.000Z');
  const at = (day) => start + (day - 1) * 24 * 60 * 60 * 1000;
  const run = (day, wanted) => simulateWarmup({ startedAt: new Date(start).toISOString(), now: at(day), wanted });
  assert.deepEqual(run(1, 80), { day: 1, cap: 50, allowed: 50 });
  assert.deepEqual(run(2, 80), { day: 2, cap: 100, allowed: 80 });
  assert.deepEqual(run(7, 150), { day: 7, cap: 100, allowed: 100 });
  assert.deepEqual(run(8, 150), { day: 8, cap: 200, allowed: 150 });
  assert.deepEqual(run(14, 250), { day: 14, cap: 200, allowed: 200 });
  assert.deepEqual(run(15, 250), { day: 15, cap: null, allowed: 250 });
  assert.equal(run(1, 80).day, 1);
  assert.deepEqual(simulateWarmup({ startedAt: '', now: at(1), wanted: 10 }), { day: null, cap: null, allowed: 0 });
});

test('no DMARC record: alignment fails too, not a tautological pass', async () => {
  const records = healthy();
  delete records[`TXT _dmarc.${DOMAIN}`];
  const result = await checkSenderDns({ domain: DOMAIN, resolvers: resolversFor(records) });
  assert.equal(statuses(result).dmarc, 'fail');
  assert.equal(statuses(result).alignment, 'fail');
});

test('SPF: a bare all is permissive; redirect or another include only warns', async () => {
  const bare = await checkSenderDns({ domain: DOMAIN, resolvers: resolversFor(healthy({ [`TXT ${DOMAIN}`]: [['v=spf1 include:spf.brevo.com all']] })) });
  assert.equal(statuses(bare).spf, 'warn');
  const redirect = await checkSenderDns({ domain: DOMAIN, resolvers: resolversFor(healthy({ [`TXT ${DOMAIN}`]: [['v=spf1 redirect=_spf.example.net']] })) });
  assert.equal(statuses(redirect).spf, 'warn');
  const nested = await checkSenderDns({ domain: DOMAIN, resolvers: resolversFor(healthy({ [`TXT ${DOMAIN}`]: [['v=spf1 include:_spf.other.net -all']] })) });
  assert.equal(statuses(nested).spf, 'warn');
  const none = await checkSenderDns({ domain: DOMAIN, resolvers: resolversFor(healthy({ [`TXT ${DOMAIN}`]: [['v=spf1 ip4:1.2.3.4 -all']] })) });
  assert.equal(statuses(none).spf, 'fail');
});
