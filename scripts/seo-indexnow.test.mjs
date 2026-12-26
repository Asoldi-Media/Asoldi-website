// IndexNow key file, submission payload and one ping (lib/seo-ops/indexnow.js).
// Fixtures are invented hosts on example.invalid. The fetch and the clock are injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildIndexNowPayload,
  generateIndexNowKey,
  indexNowKeyFile,
  indexNowSeedFields,
  isValidIndexNowKey,
  pingIndexNow,
} from '../lib/seo-ops/indexnow.js';

const HOST = 'www.example.invalid';

test('generateIndexNowKey is 32 lowercase hex chars from the injected bytes, and the key file body is that key', () => {
  let asked = 0;
  const key = generateIndexNowKey((size) => {
    asked = size;
    return Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  });
  assert.equal(asked, 16);
  assert.equal(key, '00112233445566778899aabbccddeeff');
  assert.equal(isValidIndexNowKey(key), true);
  const file = indexNowKeyFile(key);
  assert.deepEqual(file, { path: `${key}.txt`, body: key });
  assert.equal(file.body.includes('\n'), false);
  const again = generateIndexNowKey();
  assert.match(again, /^[0-9a-f]{32}$/);
  assert.notEqual(again, key);
});

test('a key is 8 to 128 letters, digits or dashes', () => {
  assert.equal(isValidIndexNowKey('AbC-1234'), true);
  assert.equal(isValidIndexNowKey('a'.repeat(128)), true);
  assert.equal(isValidIndexNowKey('a'.repeat(129)), false);
  assert.equal(isValidIndexNowKey('short'), false);
  assert.equal(isValidIndexNowKey('has_under'), false);
  assert.equal(isValidIndexNowKey('has space!'), false);
  assert.equal(isValidIndexNowKey(12345678), false);
  assert.equal(indexNowSeedFields('short', HOST), null);
  assert.equal(indexNowSeedFields('00112233445566778899aabbccddeeff', 'not a host'), null);
  assert.deepEqual(indexNowSeedFields('00112233445566778899aabbccddeeff', 'WWW.Example.Invalid'), {
    keyFile: '00112233445566778899aabbccddeeff.txt',
    keyLocation: 'https://www.example.invalid/00112233445566778899aabbccddeeff.txt',
  });
});

test('payload keeps one https URL on this host and drops a duplicate, an http URL and another host', () => {
  const key = '00112233445566778899aabbccddeeff';
  const payload = buildIndexNowPayload({
    host: 'WWW.Example.Invalid',
    key,
    urls: [
      'https://www.example.invalid/a',
      'https://www.example.invalid/a',
      'http://www.example.invalid/a',
      'https://other.example.invalid/b',
    ],
  });
  assert.deepEqual(payload, {
    host: 'www.example.invalid',
    key,
    keyLocation: `https://www.example.invalid/${key}.txt`,
    urlList: ['https://www.example.invalid/a'],
  });
});

test('a unicode host is stored as lowercase punycode and only matching URLs stay', () => {
  const key = '00112233445566778899aabbccddeeff';
  const payload = buildIndexNowPayload({
    host: 'Bücher.Example.Invalid',
    key,
    urls: [
      'https://bücher.example.invalid/a',
      'https://xn--bcher-kva.example.invalid/a',
      'https://other.example.invalid/a',
    ],
  });
  assert.equal(payload.host, 'xn--bcher-kva.example.invalid');
  assert.equal(payload.keyLocation, `https://xn--bcher-kva.example.invalid/${key}.txt`);
  assert.deepEqual(payload.urlList, ['https://xn--bcher-kva.example.invalid/a']);
  const dotted = buildIndexNowPayload({
    host: 'www.example.invalid.',
    key,
    urls: ['https://www.example.invalid./a#section', 'https://www.example.invalid/a'],
  });
  assert.equal(dotted.host, 'www.example.invalid');
  assert.deepEqual(dotted.urlList, ['https://www.example.invalid/a']);
});

test('a query string is dropped, so the same page with different queries is one entry', () => {
  const key = '00112233445566778899aabbccddeeff';
  const payload = buildIndexNowPayload({
    host: HOST,
    key,
    urls: ['https://www.example.invalid/a?session=1', 'https://www.example.invalid/a?x=2#top', 'https://www.example.invalid/a', 'https://www.example.invalid/?q=1'],
  });
  assert.deepEqual(payload.urlList, ['https://www.example.invalid/a', 'https://www.example.invalid/']);
});

test('admin, preview and cms paths are refused at any depth, in any case and percent-encoded', () => {
  const key = '00112233445566778899aabbccddeeff';
  const refused = [
    '/admin', '/admin/', '/admin/users', '/Admin/x', '/ADMIN', '/preview', '/preview/home', '/cms', '/cms/edit',
    '/en/admin/x', '/a/preview', '/x/cms/y', '/%61dmin/x', '/pre%76iew', '/%63ms', '/admin?x=1',
  ];
  for (const path of refused) {
    assert.equal(thrown(() => buildIndexNowPayload({ host: HOST, key, urls: [`https://www.example.invalid${path}`] })), 'no_urls', path);
  }
  const kept = buildIndexNowPayload({
    host: HOST,
    key,
    urls: ['https://www.example.invalid/administrator', 'https://www.example.invalid/previews', 'https://www.example.invalid/cmsx', 'https://www.example.invalid/about', 'https://www.example.invalid/admin/x', 'https://www.example.invalid/blog?next=/admin'],
  });
  assert.deepEqual(kept.urlList, [
    'https://www.example.invalid/administrator',
    'https://www.example.invalid/previews',
    'https://www.example.invalid/cmsx',
    'https://www.example.invalid/about',
    'https://www.example.invalid/blog',
  ]);
});

function refusedPaths(paths) {
  const key = '00112233445566778899aabbccddeeff';
  for (const path of paths) {
    assert.equal(thrown(() => buildIndexNowPayload({ host: HOST, key, urls: [`https://www.example.invalid${path}`] })), 'no_urls', path);
  }
}

// The shop and account pages of a client site, under the default route of each site language.
const SHOP_SEGMENTS = [
  'cart', 'handlekurv', 'varukorg', 'kurv', 'warenkorb',
  'checkout', 'kasse', 'kassa',
  'account', 'min-side', 'mina-sidor', 'min-konto', 'konto',
];

for (const segment of SHOP_SEGMENTS) {
  test(`the shop or account segment ${segment} is refused at any depth, in any case and percent-encoded`, () => {
    const encoded = segment.replace(/^./, (c) => `%${c.charCodeAt(0).toString(16)}`);
    refusedPaths([`/${segment}`, `/${segment}/`, `/${segment}/x`, `/en/${segment}/x`, `/${segment.toUpperCase()}`, `/${encoded}/x`, `/${segment}?x=1`]);
  });
}

test('names that only start like a shop or account segment stay', () => {
  const key = '00112233445566778899aabbccddeeff';
  const near = ['/kassett', '/cartoons', '/kontor', '/accounting', '/checkouts', '/kassabok', '/min-sidekick', '/kurver', '/my-cart', '/konto-info'];
  const kept = buildIndexNowPayload({ host: HOST, key, urls: near.map((path) => `https://www.example.invalid${path}`) });
  assert.deepEqual(kept.urlList, near.map((path) => `https://www.example.invalid${path}`));
});

test('a space in front of a private segment is refused, so each segment is trimmed before the compare', () => {
  // A tab is a control character and is refused on its own; only the spaces need the trim.
  refusedPaths(['/%20admin/x', '/%20%20cms', '/%C2%A0preview/x', '/%E3%80%80admin', '/%20kasse', '/x/%20min-side/y']);
});

test('a double-encoded private segment is refused', () => {
  refusedPaths(['/%2561dmin/x', '/%252561dmin', '/pre%2576iew', '/%2563ms/x', '/%25252561dmin']);
});

test('an encoded separator in front of a private segment is refused', () => {
  refusedPaths(['/x%2Fadmin', '/x%2fadmin/y', '/x%5cadmin', '/x%5Cpreview', '/a/..%2fadmin', '/a%2Fcms/y', '/x\\admin']);
});

test('a trailing dot on a private segment is refused', () => {
  refusedPaths(['/admin./x', '/admin%2e/x', '/preview../x', '/cms./', '/admin%2E%2e']);
});

test('a dot followed by a space on a private segment is refused', () => {
  refusedPaths(['/%20admin/x', '/%09preview', '/admin.%20/x', '/preview.%20/', '/cms.%20.%20/y', '/admin.%09/x', '/admin%20.%20/x']);
});

test('a NUL byte inside a private segment is refused', () => {
  refusedPaths(['/admin%00/x', '/preview%00', '/cms%00/y', '/admin%2500/x']);
});

test('a path that holds a NUL byte is refused even when no segment is private', () => {
  refusedPaths(['/blog%00/x', '/a%00b', '/%00', '/about/%2500']);
});

test('a control character in a path is refused: C0, DEL and the next-line control', () => {
  refusedPaths(['/blog%01/x', '/a%1Fb', '/x%0A', '/x%09y', '/a%0D%0Ab', '/a%7Fb', '/a%C2%85b', '/about/%2509']);
});

test('a zero-width or format character in a path is refused, one test per kind', () => {
  refusedPaths(['/a%E1%A0%8Eb']);
  refusedPaths(['/a%E2%80%8Bb', '/a%E2%80%8Cb', '/a%E2%80%8Db', '/a%E2%80%8Eb', '/a%E2%80%8Fb']);
  refusedPaths(['/a%E2%81%A0b']);
  refusedPaths(['/a%EF%BB%BFb', '/%EF%BB%BFabout']);
});

test('other format characters are refused too: direction overrides and isolates, invisible operators, Arabic marks, tag characters', () => {
  // U+202A to U+202E, U+2061, U+2066 to U+2069, U+0600, U+061C, U+E0041 (a tag letter, four bytes).
  refusedPaths(['/a%E2%80%AAb', '/a%E2%80%ABb', '/a%E2%80%ACb', '/a%E2%80%ADb', '/a%E2%80%AEb']);
  refusedPaths(['/a%E2%81%A1b', '/a%E2%81%A6b', '/a%E2%81%A9b']);
  refusedPaths(['/a%D8%80b', '/a%D8%9Cb']);
  refusedPaths(['/a%F3%A0%81%81b']);
  // And inside a segment that would otherwise be public, or as a prefix of a private word.
  refusedPaths(['/%E2%80%AEtxt.html', '/about%E2%80%AE']);
});

test('a subdivision flag emoji in a path is refused: its tag characters are format characters (intended)', () => {
  // A black flag followed by tag letters and the cancel tag (U+E0067 U+E0062 U+E0065 U+E006E U+E0067 U+E007F, the
  // England flag). The tag range U+E0020 to U+E007F is category Cf, so the whole path is refused. This is
  // deliberate: tag characters are invisible and can carry hidden text. The plain flag without tags stays accepted.
  const flag = String.fromCodePoint(0x1F3F4);
  const tags = [0xE0067, 0xE0062, 0xE0065, 0xE006E, 0xE0067, 0xE007F].map((cp) => String.fromCodePoint(cp)).join('');
  refusedPaths([`/${encodeURIComponent(flag + tags)}`, `/a/${encodeURIComponent(flag + tags)}b`, `/${encodeURIComponent(String.fromCodePoint(0xE007F))}`, `/${encodeURIComponent(String.fromCodePoint(0xE0020))}`]);
  const key = '00112233445566778899aabbccddeeff';
  const out = buildIndexNowPayload({ host: HOST, key, urls: [`https://www.example.invalid/${encodeURIComponent(flag)}`] });
  assert.equal(out.urlList.length, 1);
});

test('accents, euro, emoji, CJK, the Norwegian letters and the soft hyphen stay accepted in a path', () => {
  const key = '00112233445566778899aabbccddeeff';
  const paths = ['/caf%C3%A9', '/p/%E2%82%AC10', '/%F0%9F%98%80', '/%E6%97%A5%E6%9C%AC%E8%AA%9E', '/%C3%A6%C3%B8%C3%A5', '/%C3%86%C3%98%C3%85/x', '/co%C2%ADoperate', '/\u00e6\u00f8\u00e5/\u65e5\u672c', '/\u00ad'];
  for (const path of paths) {
    const out = buildIndexNowPayload({ host: HOST, key, urls: [`https://www.example.invalid${path}`] });
    assert.equal(out.urlList.length, 1, path);
  }
});

test('ordinary paths with accents, dashes, dots and long words stay accepted', () => {
  const key = '00112233445566778899aabbccddeeff';
  for (const path of ['/om-oss', '/kontakt.html', '/blog/2024/ny-side', '/caf%C3%A9', '/a%20b', '/p/%E2%82%AC10']) {
    const out = buildIndexNowPayload({ host: HOST, key, urls: [`https://www.example.invalid${path}`] });
    assert.equal(out.urlList.length, 1, path);
  }
});

test('a path parameter on a private segment is refused', () => {
  refusedPaths(['/admin;a=1/x', '/preview;x', '/cms;', '/admin%3Bx/y', '/admin.;x']);
});

test('a bad percent sequence in the path does not hide a private segment', () => {
  refusedPaths(['/%zz/%61dmin', '/%/admin', '/a%/%2561dmin', '/%E0%A4%A/preview']);
});

test('a path that is still changing after five decoding rounds is refused, and one that settles in five is not', () => {
  const key = '00112233445566778899aabbccddeeff';
  // Each level of nesting adds one round of decoding: nest(n) needs n + 1 rounds to settle.
  const nest = (levels) => {
    let text = '%41';
    for (let i = 0; i < levels; i += 1) text = text.replaceAll('%', '%25');
    return `/${text}x`;
  };
  refusedPaths([nest(5), nest(6), nest(9)]);
  const kept = buildIndexNowPayload({ host: HOST, key, urls: [`https://www.example.invalid${nest(4)}`] });
  assert.equal(kept.urlList.length, 1);
});

test('only the path is checked: a private word in the query or in a longer name stays', () => {
  const key = '00112233445566778899aabbccddeeff';
  const kept = buildIndexNowPayload({
    host: HOST,
    key,
    urls: ['https://www.example.invalid/blog?next=/admin', 'https://www.example.invalid/blog?x=%2Fcms', 'https://www.example.invalid/admins', 'https://www.example.invalid/my.admin/x', 'https://www.example.invalid/100%25/x'],
  });
  assert.deepEqual(kept.urlList, [
    'https://www.example.invalid/blog',
    'https://www.example.invalid/admins',
    'https://www.example.invalid/my.admin/x',
    'https://www.example.invalid/100%25/x',
  ]);
});

test('unusable input throws bad_host, bad_key or no_urls, and a URL over 2048 chars is left out', () => {
  const key = '00112233445566778899aabbccddeeff';
  assert.equal(thrown(() => buildIndexNowPayload({ host: 'https://www.example.invalid', key, urls: ['https://www.example.invalid/a'] })), 'bad_host');
  assert.equal(thrown(() => buildIndexNowPayload({ host: HOST, key: 'bad key', urls: ['https://www.example.invalid/a'] })), 'bad_key');
  assert.equal(thrown(() => buildIndexNowPayload({ host: HOST, key, urls: ['http://www.example.invalid/a'] })), 'no_urls');
  const long = `https://www.example.invalid/${'a'.repeat(2048)}`;
  assert.ok(long.length > 2048);
  const payload = buildIndexNowPayload({
    host: HOST,
    key,
    urls: [long, 'https://www.example.invalid/ok'],
  });
  assert.deepEqual(payload.urlList, ['https://www.example.invalid/ok']);
});

test('one publish sends one POST with the key and keyLocation', async () => {
  const key = '00112233445566778899aabbccddeeff';
  const seen = [];
  const result = await pingIndexNow({
    host: HOST,
    key,
    urls: ['https://www.example.invalid/a', 'https://www.example.invalid/a', 'http://www.example.invalid/no'],
    now: 1_000,
    state: new Map(),
    fetchFn: async (url, opts) => {
      seen.push({ url, opts });
      return { status: 200 };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.indexnow.org/indexnow');
  assert.equal(seen[0].opts.method, 'POST');
  assert.equal(seen[0].opts.headers['content-type'], 'application/json');
  assert.ok(seen[0].opts.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(seen[0].opts.body), {
    host: HOST,
    key,
    keyLocation: `https://${HOST}/${key}.txt`,
    urlList: ['https://www.example.invalid/a'],
  });
  assert.deepEqual(result, { ok: true, status: 200, sent: 1, dropped: 2, reason: null });
});

test('202 is accepted, and 400, 403, 422 and 429 map to reasons', async () => {
  const key = '00112233445566778899aabbccddeeff';
  const reasons = [
    [202, true, null],
    [400, false, 'bad_request'],
    [403, false, 'key_rejected'],
    [422, false, 'url_mismatch'],
    [429, false, 'rate_limited'],
  ];
  for (const [status, ok, reason] of reasons) {
    const result = await pingIndexNow({
      host: HOST,
      key,
      urls: ['https://www.example.invalid/a'],
      now: status,
      state: new Map(),
      fetchFn: async () => ({ status }),
    });
    assert.equal(result.ok, ok, String(status));
    assert.equal(result.status, status);
    assert.equal(result.reason, reason, String(status));
  }
});

test('a second ping inside 60 seconds is throttled and does not call fetch', async () => {
  const key = '00112233445566778899aabbccddeeff';
  const state = new Map();
  let calls = 0;
  const input = {
    host: 'WWW.Example.Invalid',
    key,
    urls: ['https://www.example.invalid/a'],
    state,
    fetchFn: async () => {
      calls += 1;
      return { status: 200 };
    },
  };
  const first = await pingIndexNow({ ...input, now: 10_000 });
  assert.equal(first.ok, true);
  assert.equal(calls, 1);
  const second = await pingIndexNow({ ...input, now: 10_000 + 59_999 });
  assert.deepEqual(second, { ok: false, status: null, sent: 0, dropped: 0, reason: 'throttled' });
  assert.equal(calls, 1);
  const third = await pingIndexNow({ ...input, now: 10_000 + 60_000 });
  assert.equal(third.ok, true);
  assert.equal(calls, 2);
  const other = await pingIndexNow({
    ...input,
    host: 'other.example.invalid',
    urls: ['https://other.example.invalid/a'],
    now: 10_000,
  });
  assert.equal(other.ok, true);
  assert.equal(calls, 3);
});

test('the hold is kept per site host and endpoint host: another endpoint is not held, the same one is', async () => {
  const state = new Map();
  const urls = [];
  const input = {
    host: HOST,
    key: '00112233445566778899aabbccddeeff',
    urls: ['https://www.example.invalid/a'],
    state,
    fetchFn: async (url) => {
      urls.push(url);
      return { status: 200 };
    },
  };
  const main = await pingIndexNow({ ...input, now: 10_000 });
  const bing = await pingIndexNow({ ...input, now: 11_000, endpoint: 'https://www.bing.com/indexnow' });
  assert.equal(main.ok, true);
  assert.equal(bing.ok, true);
  assert.deepEqual(urls, ['https://api.indexnow.org/indexnow', 'https://www.bing.com/indexnow']);
  const again = await pingIndexNow({ ...input, now: 12_000, endpoint: 'https://www.bing.com/indexnow' });
  assert.equal(again.reason, 'throttled');
  assert.equal(urls.length, 2);
  // The same endpoint host for another site is its own hold.
  const other = await pingIndexNow({ ...input, host: 'other.example.invalid', urls: ['https://other.example.invalid/'], now: 12_000, endpoint: 'https://www.bing.com/indexnow' });
  assert.equal(other.ok, true);
});

test('a stamp ahead of the clock is not a hold: with the clock stepped back the ping goes out and the stamp moves back', async () => {
  const state = new Map();
  let calls = 0;
  const input = {
    host: HOST,
    key: '00112233445566778899aabbccddeeff',
    urls: ['https://www.example.invalid/a'],
    state,
    fetchFn: async () => {
      calls += 1;
      return { status: 200 };
    },
  };
  assert.equal((await pingIndexNow({ ...input, now: 1_000_000 })).ok, true);
  assert.equal((await pingIndexNow({ ...input, now: 1_000_000 - 300_000 })).ok, true);
  // One millisecond ahead is also not a hold; the same instant is.
  assert.equal((await pingIndexNow({ ...input, now: 1_000_000 - 300_001 })).ok, true);
  assert.equal((await pingIndexNow({ ...input, now: 1_000_000 - 300_001 })).reason, 'throttled');
  assert.equal(calls, 3);
});

test('a fetch that throws is network and is not rethrown', async () => {
  const result = await pingIndexNow({
    host: HOST,
    key: '00112233445566778899aabbccddeeff',
    urls: ['https://www.example.invalid/a'],
    now: 5_000,
    state: new Map(),
    fetchFn: async () => {
      throw new Error('socket down');
    },
  });
  assert.deepEqual(result, { ok: false, status: null, sent: 1, dropped: 0, reason: 'network' });
});

test('an http endpoint is refused and fetch is not called', async () => {
  let calls = 0;
  const result = await pingIndexNow({
    host: HOST,
    key: '00112233445566778899aabbccddeeff',
    urls: ['https://www.example.invalid/a'],
    endpoint: 'http://api.indexnow.org/indexnow',
    now: 1,
    state: new Map(),
    fetchFn: async () => {
      calls += 1;
      return { status: 200 };
    },
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, { ok: false, status: null, sent: 0, dropped: 0, reason: 'bad_endpoint' });
});

test('10001 URLs are cut to 10000 and the extra one is dropped', async () => {
  const key = '00112233445566778899aabbccddeeff';
  const urls = Array.from({ length: 10001 }, (_, i) => `https://www.example.invalid/p/${i}`);
  let posted = 0;
  const result = await pingIndexNow({
    host: HOST,
    key,
    urls,
    now: 1,
    state: new Map(),
    endpoint: 'https://www.bing.com/indexnow',
    fetchFn: async (url, opts) => {
      assert.equal(url, 'https://www.bing.com/indexnow');
      posted = JSON.parse(opts.body).urlList.length;
      return { status: 200 };
    },
  });
  assert.equal(posted, 10000);
  assert.equal(result.sent, 10000);
  assert.equal(result.dropped, 1);
  assert.equal(result.ok, true);
});

test('a fetch that ignores the abort signal returns network, and that host still waits', { timeout: 800 }, async () => {
  const state = new Map();
  let calls = 0;
  const input = {
    host: HOST,
    key: '00112233445566778899aabbccddeeff',
    urls: ['https://www.example.invalid/a'],
    state,
    timeoutMs: 30,
    fetchFn: () => {
      calls += 1;
      return new Promise(() => {});
    },
  };
  const first = await pingIndexNow({ ...input, now: 20_000 });
  assert.deepEqual(first, { ok: false, status: null, sent: 1, dropped: 0, reason: 'network' });
  assert.equal(calls, 1);
  const second = await pingIndexNow({ ...input, now: 21_000 });
  assert.deepEqual(second, { ok: false, status: null, sent: 0, dropped: 0, reason: 'throttled' });
  assert.equal(calls, 1);
});

test('only the four public https hosts are called, and an internal host is refused', async () => {
  const key = '00112233445566778899aabbccddeeff';
  const allowed = [
    'https://api.indexnow.org/indexnow',
    'https://www.bing.com/indexnow',
    'https://yandex.com/indexnow',
    'https://search.seznam.cz/indexnow',
  ];
  for (const endpoint of allowed) {
    let called = '';
    const result = await pingIndexNow({
      host: HOST,
      key,
      urls: ['https://www.example.invalid/a'],
      endpoint,
      now: endpoint.length,
      state: new Map(),
      fetchFn: async (url) => {
        called = url;
        return { status: 200 };
      },
    });
    assert.equal(result.ok, true, endpoint);
    assert.equal(called, endpoint);
  }
  const refused = [
    'https://127.0.0.1/indexnow',
    'https://example.invalid/indexnow',
    'https://api.indexnow.org.example.invalid/indexnow',
    'https://bing.com/indexnow',
    'https://api.indexnow.org:8443/indexnow',
  ];
  for (const endpoint of refused) {
    let calls = 0;
    const result = await pingIndexNow({
      host: HOST,
      key,
      urls: ['https://www.example.invalid/a'],
      endpoint,
      now: 4,
      state: new Map(),
      fetchFn: async () => {
        calls += 1;
        return { status: 200 };
      },
    });
    assert.equal(calls, 0, endpoint);
    assert.equal(result.ok, false, endpoint);
    assert.equal(result.reason, 'bad_endpoint', endpoint);
  }
});

test('a URL with a non-empty port is not kept on this host', () => {
  const key = '00112233445566778899aabbccddeeff';
  const payload = buildIndexNowPayload({
    host: HOST,
    key,
    urls: ['https://www.example.invalid:8443/a', 'https://www.example.invalid/b'],
  });
  assert.deepEqual(payload.urlList, ['https://www.example.invalid/b']);
  assert.equal(thrown(() => buildIndexNowPayload({
    host: HOST,
    key,
    urls: ['https://www.example.invalid:8443/a'],
  })), 'no_urls');
});

test('a bad host, a bad key, no urls, or a null argument returns a reason and does not throw', async () => {
  const key = '00112233445566778899aabbccddeeff';
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    return { status: 200 };
  };
  const badHost = await pingIndexNow({
    host: 'not a host',
    key,
    urls: ['https://www.example.invalid/a'],
    now: 1,
    state: new Map(),
    fetchFn,
  });
  const badKey = await pingIndexNow({
    host: HOST,
    key: 'bad key',
    urls: ['https://www.example.invalid/a'],
    now: 1,
    state: new Map(),
    fetchFn,
  });
  const noUrls = await pingIndexNow({
    host: HOST,
    key,
    urls: [],
    now: 1,
    state: new Map(),
    fetchFn,
  });
  const empty = await pingIndexNow(null);
  assert.deepEqual(badHost, { ok: false, status: null, sent: 0, dropped: 0, reason: 'bad_host' });
  assert.deepEqual(badKey, { ok: false, status: null, sent: 0, dropped: 0, reason: 'bad_key' });
  assert.deepEqual(noUrls, { ok: false, status: null, sent: 0, dropped: 0, reason: 'no_urls' });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'bad_host');
  assert.equal(calls, 0);
});

test('the caller note requires a pinned guarded POST because safeFetch is GET-only', () => {
  const source = readFileSync(new URL('../lib/seo-ops/indexnow.js', import.meta.url), 'utf8');
  assert.match(source, /Hooks: the real caller must wrap a pinned, SSRF-guarded POST \(safeFetch is GET-only\)\./);
});

test('the throttle comment says the stamp is before the call and failures also wait', () => {
  const source = readFileSync(new URL('../lib/seo-ops/indexnow.js', import.meta.url), 'utf8');
  assert.match(source, /The throttle is stamped before the call, and failures also wait\./);
});

function thrown(fn) {
  try {
    fn();
    return '';
  } catch (error) {
    return error.code || '';
  }
}
