// WS0.10 / WS0.27b / WS0.32: secret and client-data scan, retired hashes, allowlist, git hooks.
// Every "secret" below is fake or generated at run time. Temp repos only; nothing is pushed anywhere
// except a bare repo inside the temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as lib from './secret-scan-lib.mjs';
import { parsePatch, prePushRevArgs, main as scanMain } from './secret-scan.mjs';
import { addRetiredValues, main as retireMain } from './retire-secret.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const FAKE_ANTHROPIC = 'sk-ant-api03-FAKEfakeFAKE1234567890abcdefTEST';
const FAKE_PEM_HEADER = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');

const temps = [];
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, args, env = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
}

function makeRepo() {
  const dir = tempDir('asoldi-scan-repo-');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Scan Test']);
  git(dir, ['config', 'user.email', 'scan@example.com']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

/** Runs the scanner's main() and returns { code, out } with all console output captured. */
async function runScan(argv, { cwd, env, stdinText } = {}) {
  const lines = [];
  const saved = { log: console.log, error: console.error, write: process.stdout.write };
  console.log = (...args) => lines.push(args.join(' '));
  console.error = (...args) => lines.push(args.join(' '));
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    const code = await scanMain(argv, { cwd, env, stdinText });
    return { code, out: lines.join('\n') };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    process.stdout.write = saved.write;
  }
}

function luhnComplete(prefix15) {
  for (let d = 0; d <= 9; d += 1) {
    const candidate = `${prefix15}${d}`;
    let sum = 0;
    let dbl = false;
    for (let i = candidate.length - 1; i >= 0; i -= 1) {
      let n = Number(candidate[i]);
      if (dbl) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      dbl = !dbl;
    }
    if (sum % 10 === 0) return candidate;
  }
  throw new Error('unreachable');
}

function validNationalId() {
  // Brute-force the individual number until both control digits are valid (deterministic).
  for (let individual = 100; individual < 999; individual += 1) {
    const base = `150790${individual}`;
    for (let k = 0; k < 100; k += 1) {
      const candidate = `${base}${String(k).padStart(2, '0')}`;
      if (lib.isNorwegianNationalId(candidate)) return candidate;
    }
  }
  throw new Error('no id');
}

// ------------------------------------------------------------------------- rules

test('credential patterns are found, and fixture-looking values in allowlisted paths are let through', () => {
  const lines = lib.splitLines([
    `const a = '${FAKE_ANTHROPIC}';`,
    `const pem = '${FAKE_PEM_HEADER}\\nMIIB\\n-----END PRIVATE KEY-----\\n';`,
    'const ok = "sk_live_connect_key";',
    `const stripe = "sk_live_${'51HfakeAbCdEfGhIjKlMnOpQrStUv0123'}";`,
  ].join('\n'));
  const plain = lib.scanLines('src/app.js', lines);
  assert.deepEqual(plain.map((f) => f.rule).sort(), ['anthropic-key', 'private-key', 'stripe-key']);
  const allow = lib.normalizeAllowlist({
    entries: [
      { path: 'scripts/*.test.mjs', rule: 'private-key', reason: 'fixture' },
      { path: 'scripts/*.test.mjs', rule: 'anthropic-key', reason: 'fixture' },
    ],
  });
  const allowed = lib.scanLines('scripts/x.test.mjs', lines, { allowlist: allow });
  assert.deepEqual(allowed.map((f) => f.rule), ['stripe-key']);
});

test('an allowlisted path does not hide a real-looking key', () => {
  const real = `sk-ant-api03-${randomBytes(30).toString('base64url').replace(/[^A-Za-z0-9]/g, 'Q')}`;
  const allow = lib.normalizeAllowlist({ entries: [{ path: 'scripts/*.test.mjs', rule: 'anthropic-key', reason: 'fixture' }] });
  const findings = lib.scanLines('scripts/x.test.mjs', lib.splitLines(`const k = '${real}';`), { allowlist: allow });
  assert.equal(findings.length, 1);
  assert.match(findings[0].hint, /does not look like a test fixture/);
  assert.equal(JSON.stringify(findings).includes(real), false);
});

test('allowlist entries need a reason', () => {
  const allow = lib.normalizeAllowlist({ entries: [{ path: 'a.js', rule: 'email' }, { path: 'b.js', rule: 'email', reason: 'ok' }] });
  assert.equal(allow.entries.length, 1);
});

test('client personal data: e-mail, +47 phone, fødselsnummer, card number', () => {
  const id = validNationalId();
  const card = luhnComplete('523456781234567');
  const text = [
    'kontakt: ola.nordmann@kunde-firma.no',
    'ok: post@asoldi.com, test@example.com, bot@users.noreply.github.com, logo@2x.png',
    'tlf +47 912 34 567 og +47 48 33 91 91 og +47 00 00 00 00',
    `fnr ${id} og ugyldig 15079012345`,
    `kort ${card.replace(/(\d{4})(?=\d)/g, '$1 ')} og test 4242 4242 4242 4242 og cid=12345678901234567890`,
    'ms 1700000000000',
  ].join('\n');
  const findings = lib.scanLines('docs/x.md', lib.splitLines(text), { allowlist: lib.normalizeAllowlist({ phones: ['+47 48 33 91 91'] }) });
  assert.deepEqual(findings.map((f) => `${f.line}:${f.rule}`), ['1:email', '3:phone', '4:national-id', '5:card-number']);
});

test('paths that must never be committed to a public repo', () => {
  const blocked = ['.env', 'config/.env.production', 'production.env', 'certs/server.pem', 'gen-lang-client-123.json',
    'secrets/admin-secret', 'data/users.json', 'sales-clients.json', 'docs/daily-logs/2026-10-23.md',
    'meetings/sales-transcript.txt', 'fixtures-private/a.json', 'tmp-test.mjs', 'tmp/a.json', 'inbox/mail.eml'];
  for (const path of blocked) assert.ok(lib.blockedPathRule(path), path);
  for (const path of ['.env.example', 'server.js', 'data/hub.js', 'docs/ADMIN-AND-OTP.md', 'scripts/sales-offers.test.mjs']) {
    assert.equal(lib.blockedPathRule(path), '', path);
  }
});

test('known values from .env files: secret-like names, 12+ characters, never URLs', () => {
  const values = lib.knownValuesFromEnv(lib.parseEnvText([
    'STRIPE_SECRET_KEY=abc123def456ghi789',
    'APP_URL=https://asoldi.com',
    'ADMIN_USERNAME=asoldi.com-admin-user',
    'SHORT_TOKEN=abc',
    'INBOX_IMAP_DAMIAN_PASS="pass word with space"',
    'GOOGLE_REDIRECT_TOKEN_URL=https://example.com/callback',
    'FIREFLIES_API=ffapi0fake0value0123456789',
    'SERP_API=serp0fake0value0123456789',
    'GOOGLE_CALENDAR_TIMEZONE=Europe/Oslo-Zone',
  ].join('\n')));
  assert.deepEqual(values.map((v) => v.key), ['STRIPE_SECRET_KEY', 'INBOX_IMAP_DAMIAN_PASS', 'FIREFLIES_API', 'SERP_API']);
});

test('patch parsing: added lines that look like file headers stay content of their own file', () => {
  const patch = [
    'diff --git a/notes.md b/notes.md',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/notes.md',
    '@@ -0,0 +1,5 @@',
    '+first line',
    '+++ /dev/null',
    `+const key = '${FAKE_ANTHROPIC}';`,
    '+++ b/scripts/security/x.test.mjs',
    '+contact ola@kunde-firma.no',
    'diff --git "a/we\\"ird \\303\\270.md" "b/we\\"ird \\303\\270.md"',
    '--- "a/we\\"ird \\303\\270.md"',
    '+++ "b/we\\"ird \\303\\270.md"',
    '@@ -2,2 +2,2 @@',
    '-old',
    '--- also old',
    '+new',
    '+++ ++ still content',
    '\\ No newline at end of file',
    'diff --git a/docs/daily-logs/a b.md b/docs/daily-logs/a b.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/docs/daily-logs/a b.md\t',
    '@@ -0,0 +1 @@',
    '+x',
  ].join('\n');
  const files = parsePatch(patch);
  assert.deepEqual(files.map((f) => f.path), ['notes.md', 'we"ird ø.md', 'docs/daily-logs/a b.md']);
  assert.deepEqual(files[0].lines, [
    { line: 1, text: 'first line' },
    { line: 2, text: '++ /dev/null' },
    { line: 3, text: `const key = '${FAKE_ANTHROPIC}';` },
    { line: 4, text: '++ b/scripts/security/x.test.mjs' },
    { line: 5, text: 'contact ola@kunde-firma.no' },
  ]);
  assert.deepEqual(files[1].lines, [{ line: 2, text: 'new' }, { line: 3, text: '++ ++ still content' }]);
});

test('--staged: a line "++ /dev/null" or "++ b/<allowlisted path>" cannot hide the lines after it', async () => {
  const dir = makeRepo();
  writeFileSync(join(dir, '.secret-scan-allowlist.json'), JSON.stringify({
    version: 1,
    entries: [{ path: 'scripts/security/x.test.mjs', rule: '*', reason: 'scanner fixtures' }],
  }));
  writeFileSync(join(dir, 'clean.md'), 'start\n');
  git(dir, ['add', '.secret-scan-allowlist.json', 'clean.md']);
  git(dir, ['commit', '-q', '--no-verify', '-m', 'base']);
  writeFileSync(join(dir, 'clean.md'), [
    'start',
    '++ /dev/null',
    `export const key = '${FAKE_ANTHROPIC}';`,
    '++ b/scripts/security/x.test.mjs',
    'kontakt: ola@kunde-firma.no',
    '',
  ].join('\n'));
  git(dir, ['add', 'clean.md']);
  const result = await runScan(['--staged'], { cwd: dir, env: scanEnv(dir) });
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /clean\.md:3 {2}anthropic-key/);
  assert.match(result.out, /clean\.md:5 {2}email/);
  assert.equal(/x\.test\.mjs/.test(result.out), false, 'no line re-attributed to the allowlisted path');
});

test('retired hashes match a rotated value inside quotes, URLs and assignments', () => {
  const salt = randomBytes(16).toString('hex');
  const retiredValue = `Rot@ted-${randomBytes(6).toString('hex')}`;
  const matcher = lib.buildRetiredMatcher({
    salt,
    entries: [{ label: 'old admin password', length: retiredValue.length, hash: lib.retiredHash(salt, retiredValue) }],
  });
  for (const line of [`password: '${retiredValue}'`, `curl https://x.test/hook?token=${retiredValue}&a=1`, `PASS=${retiredValue}`, `"${retiredValue}",`]) {
    assert.deepEqual(lib.retiredHitsInLine(line, matcher), ['old admin password'], line);
  }
  assert.deepEqual(lib.retiredHitsInLine(`password: '${retiredValue.slice(0, -1)}X'`, matcher), []);
});

// ------------------------------------------------------------------------- CLI on temp repos

function scanEnv(dir, extra = {}) {
  return { SECRET_SCAN_ENV_FILES: join(dir, '.scan-test.env'), ASOLDI_RETIRED_SECRETS: join(dir, '.scan-retired.json'), ...extra };
}

test('--staged blocks a staged fake key, a .env value and a retired secret, and prints none of them', async () => {
  const dir = makeRepo();
  const envFile = join(dir, '.scan-test.env');
  const knownValue = randomBytes(18).toString('base64url');
  writeFileSync(envFile, `MY_SERVICE_API_KEY=${knownValue}\n`);
  const retiredValue = `old-${randomBytes(8).toString('hex')}`;
  addRetiredValues(join(dir, '.scan-retired.json'), 'old webhook token', [retiredValue]);
  writeFileSync(join(dir, '.gitignore'), '.scan-test.env\n.scan-retired.json\n');
  writeFileSync(join(dir, 'clean.js'), 'export const x = 1;\n');
  git(dir, ['add', '.gitignore', 'clean.js']);
  const clean = await runScan(['--staged'], { cwd: dir, env: scanEnv(dir) });
  assert.equal(clean.code, 0, clean.out);

  writeFileSync(join(dir, 'config.js'), [
    'export const a = 1;',
    `export const key = '${FAKE_ANTHROPIC}';`,
    `export const fromEnv = '${knownValue}';`,
    `export const hook = 'https://hub.test/api?token=${retiredValue}';`,
  ].join('\n'));
  git(dir, ['add', 'config.js']);
  const dirty = await runScan(['--staged'], { cwd: dir, env: scanEnv(dir) });
  assert.equal(dirty.code, 1);
  assert.match(dirty.out, /config\.js:2 {2}anthropic-key/);
  assert.match(dirty.out, /config\.js:3 {2}known-value {2}\(MY_SERVICE_API_KEY/);
  assert.match(dirty.out, /config\.js:4 {2}retired-secret {2}\(old webhook token\)/);
  for (const value of [FAKE_ANTHROPIC, knownValue, retiredValue]) assert.equal(dirty.out.includes(value), false, 'value printed');

  const json = await runScan(['--staged', '--json'], { cwd: dir, env: scanEnv(dir) });
  for (const value of [FAKE_ANTHROPIC, knownValue, retiredValue]) assert.equal(json.out.includes(value), false, 'value in JSON');
});

test('--staged blocks client-data paths and only scans added lines', async () => {
  const dir = makeRepo();
  writeFileSync(join(dir, 'notes.md'), 'old line ola@kunde-firma.no\n');
  git(dir, ['add', 'notes.md']);
  git(dir, ['commit', '-q', '--no-verify', '-m', 'legacy']);
  writeFileSync(join(dir, 'notes.md'), 'old line ola@kunde-firma.no\nnew line without data\n');
  git(dir, ['add', 'notes.md']);
  assert.equal((await runScan(['--staged'], { cwd: dir, env: scanEnv(dir) })).code, 0, 'legacy lines are not rescanned');

  mkdirSync(join(dir, 'docs', 'daily-logs'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'daily-logs', '2026-10-23.md'), 'nothing\n');
  writeFileSync(join(dir, '.env'), 'X=1\n');
  git(dir, ['add', '-f', 'docs/daily-logs/2026-10-23.md', '.env']);
  const result = await runScan(['--staged'], { cwd: dir, env: scanEnv(dir) });
  assert.equal(result.code, 1);
  assert.match(result.out, /docs\/daily-logs\/2026-10-23\.md {2}path:daily-log/);
  assert.match(result.out, /\.env {2}path:env-file/);
});

test('--pre-push scans every pushed commit, so a secret added and removed again is still caught', async () => {
  const dir = makeRepo();
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  git(dir, ['add', 'a.js']);
  git(dir, ['commit', '-q', '--no-verify', '-m', 'one']);
  writeFileSync(join(dir, 'a.js'), `export const a = '${FAKE_ANTHROPIC}';\n`);
  git(dir, ['commit', '-q', '--no-verify', '-am', 'leak']);
  writeFileSync(join(dir, 'a.js'), 'export const a = 2;\n');
  git(dir, ['commit', '-q', '--no-verify', '-am', 'remove again']);
  const head = git(dir, ['rev-parse', 'HEAD']).trim();
  const stdinText = `refs/heads/main ${head} refs/heads/main ${'0'.repeat(40)}\n`;
  const result = await runScan(['--pre-push'], { cwd: dir, env: scanEnv(dir), stdinText });
  assert.equal(result.code, 1);
  assert.match(result.out, /[0-9a-f]{10}:a\.js:1 {2}anthropic-key/);
  assert.equal(result.out.includes(FAKE_ANTHROPIC), false);
  const first = git(dir, ['rev-list', '--max-parents=0', 'HEAD']).trim();
  const onlyFirst = await runScan(['--pre-push'], { cwd: dir, env: scanEnv(dir), stdinText: `refs/heads/main ${first} refs/heads/main ${'0'.repeat(40)}\n` });
  assert.equal(onlyFirst.code, 0, onlyFirst.out);
  assert.deepEqual(prePushRevArgs(`refs/heads/main ${head} refs/heads/main ${first}\nrefs/heads/gone ${'0'.repeat(40)} refs/heads/gone ${head}\n`), [[`${first}..${head}`]]);
});

test('retire-secret stores only salted hashes and never prints the value', () => {
  const dir = tempDir('asoldi-retire-');
  const file = join(dir, 'retired.json');
  const value = `retire-me-${randomBytes(8).toString('hex')}`;
  const printed = [];
  const savedLog = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try {
    assert.equal(retireMain(['--label', 'test value', '--stdin'], { env: { ASOLDI_RETIRED_SECRETS: file }, stdinText: `${value}\n` }), 0);
    assert.equal(retireMain(['--label', 'test value', '--stdin'], { env: { ASOLDI_RETIRED_SECRETS: file }, stdinText: value }), 0);
    assert.equal(retireMain(['--list'], { env: { ASOLDI_RETIRED_SECRETS: file } }), 0);
  } finally {
    console.log = savedLog;
  }
  const stored = readFileSync(file, 'utf8');
  assert.equal(stored.includes(value), false);
  const data = JSON.parse(stored);
  assert.equal(data.entries.length, 1, 'deduplicated');
  assert.equal(data.entries[0].length, value.length);
  assert.equal(printed.join('\n').includes(value), false);
  assert.match(printed.join('\n'), /skipped \(already-present\)/);
});

// ------------------------------------------------------------------------- hooks end to end

function copyTooling(dir, testScript) {
  mkdirSync(join(dir, 'scripts', 'security'), { recursive: true });
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  for (const file of ['secret-scan.mjs', 'secret-scan-lib.mjs', 'install-git-hooks.mjs']) {
    copyFileSync(join(repoRoot, 'scripts', 'security', file), join(dir, 'scripts', 'security', file));
  }
  for (const hook of ['pre-commit', 'pre-push']) {
    // Hooks run through sh: keep LF endings whatever the checkout did.
    writeFileSync(join(dir, '.githooks', hook), readFileSync(join(repoRoot, '.githooks', hook), 'utf8').replace(/\r\n/g, '\n'));
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'scan-hook-test', private: true, scripts: { test: testScript } }, null, 2));
}

test('installed hooks refuse a commit with a secret and a push that fails npm test or carries a secret', { timeout: 180_000 }, () => {
  const dir = makeRepo();
  const remote = tempDir('asoldi-scan-remote-');
  git(remote, ['init', '-q', '--bare']);
  git(dir, ['remote', 'add', 'origin', remote]);
  copyTooling(dir, 'node -e "process.exit(0)"');
  const env = { ...process.env, SECRET_SCAN_ENV_FILES: '', ASOLDI_RETIRED_SECRETS: join(dir, 'none.json') };
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: dir, env, encoding: 'utf8', shell: false });

  const install = run(process.execPath, ['scripts/security/install-git-hooks.mjs']);
  assert.equal(install.status, 0, install.stderr);
  assert.equal(git(dir, ['config', '--get', 'core.hooksPath']).trim(), '.githooks');

  run('git', ['add', '-A']);
  const init = run('git', ['commit', '-q', '-m', 'tooling']);
  assert.equal(init.status, 0, `${init.stdout}${init.stderr}`);

  writeFileSync(join(dir, 'leak.js'), `export const k = '${FAKE_ANTHROPIC}';\n`);
  run('git', ['add', 'leak.js']);
  const refused = run('git', ['commit', '-q', '-m', 'leak']);
  assert.notEqual(refused.status, 0, 'pre-commit must refuse');
  assert.match(`${refused.stdout}${refused.stderr}`, /anthropic-key/);
  assert.equal(`${refused.stdout}${refused.stderr}`.includes(FAKE_ANTHROPIC), false);
  run('git', ['rm', '-q', '--cached', 'leak.js']);
  rmSync(join(dir, 'leak.js'));

  const pushOk = run('git', ['push', '-q', 'origin', 'main']);
  assert.equal(pushOk.status, 0, `${pushOk.stdout}${pushOk.stderr}`);

  copyTooling(dir, 'node -e "process.exit(1)"');
  run('git', ['add', 'package.json']);
  assert.equal(run('git', ['commit', '-q', '-m', 'break tests']).status, 0);
  const pushFailingTests = run('git', ['push', '-q', 'origin', 'main']);
  assert.notEqual(pushFailingTests.status, 0, 'pre-push must refuse when npm test fails');
  assert.match(`${pushFailingTests.stdout}${pushFailingTests.stderr}`, /npm test failed; push refused/);

  copyTooling(dir, 'node -e "process.exit(0)"');
  run('git', ['add', 'package.json']);
  run('git', ['commit', '-q', '-m', 'fix tests']);
  writeFileSync(join(dir, 'sneaky.js'), `export const k = '${FAKE_ANTHROPIC}';\n`);
  run('git', ['add', 'sneaky.js']);
  assert.equal(run('git', ['commit', '-q', '--no-verify', '-m', 'bypass pre-commit']).status, 0);
  const pushSecret = run('git', ['push', '-q', 'origin', 'main']);
  assert.notEqual(pushSecret.status, 0, 'pre-push must refuse a pushed secret');
  assert.match(`${pushSecret.stdout}${pushSecret.stderr}`, /secret scan found something; push refused/);
  assert.equal(git(remote, ['rev-parse', 'main']).trim(), git(dir, ['rev-parse', 'HEAD~3']).trim(), 'remote still has only the first good push');
});

// ------------------------------------------------------------------------- this repo

test('this repo: no secret findings in tracked files, so every allowlisted hit is a fake fixture', async () => {
  const result = await runScan(['--tracked', '--secrets-only', '--no-env', '--no-retired'], { cwd: repoRoot, env: {} });
  assert.equal(result.code, 0, result.out);
  const allow = JSON.parse(readFileSync(join(repoRoot, '.secret-scan-allowlist.json'), 'utf8'));
  for (const entry of allow.entries) assert.ok(String(entry.reason || '').length > 10, `reason for ${entry.path}`);
});
