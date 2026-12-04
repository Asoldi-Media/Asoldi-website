// Claude credit and outage failures: one client message, a 15-minute pause, and a photo import that skips.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import sharp from 'sharp';
import {
  AI_UNAVAILABLE_MESSAGE,
  __resetAiBreakerForTests,
  __setAiBreakerClockForTests,
  aiBreakerState,
  claudeLegacyMessages,
} from '../lib/claude-messages.js';
import { extractIngestText, ingestProductSources } from '../lib/ai-assistant/products-ingest.js';

const PROVIDER_TEXT = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.';
const PHOTO_NOTE = 'Bildet kunne ikke leses nå: AI-assistenten er midlertidig utilgjengelig. Last opp produktlisten som tekst, PDF, Word eller Excel, eller prøv bildet igjen senere.';
const REQUEST_MARKER = 'request-body-marker-not-for-logs';
const CONFIG = { apiKey: 'test-key', model: 'claude-haiku-5-5', effort: 'medium' };
const FIFTEEN_MIN = 15 * 60 * 1000;

function httpResult(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function providerError(status, message) {
  return httpResult(status, { error: { type: 'invalid_request_error', message } });
}

function okMessage() {
  return httpResult(200, {
    id: 'msg_test',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 1, output_tokens: 1 },
    model: 'claude-haiku-5-5',
  });
}

function callClaude(fetchImpl) {
  return claudeLegacyMessages({
    config: CONFIG,
    fetchImpl,
    messages: [{ role: 'user', content: REQUEST_MARKER }],
  });
}

function titlesOf(catalogs = []) {
  const titles = [];
  for (const catalog of catalogs || []) {
    for (const category of catalog.categories || []) {
      for (const product of category.products || []) titles.push(product.title || product.name || '');
    }
  }
  return titles;
}

describe('AI unavailable', { concurrency: false }, () => {
  beforeEach(() => {
    __resetAiBreakerForTests();
  });

  test('three credit failures in flight at once log one warning', async () => {
    let now = 1_700_000_000_000;
    __setAiBreakerClockForTests(() => now);
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const fetchImpl = async () => { await gate; return providerError(400, PROVIDER_TEXT); };
      const calls = [callClaude(fetchImpl), callClaude(fetchImpl), callClaude(fetchImpl)];
      release();
      const results = await Promise.allSettled(calls);
      for (const r of results) {
        assert.equal(r.status, 'rejected');
        assert.equal(r.reason.code, 'ai-unavailable');
      }
      assert.equal(warnings.length, 1, 'one warn for concurrent failures');
    } finally {
      console.warn = originalWarn;
    }
  });

  test('a credit-balance 400 becomes ai-unavailable and the next call does not fetch', async () => {
    assert.equal(AI_UNAVAILABLE_MESSAGE, 'AI er midlertidig utilgjengelig. Prøv igjen senere.');
    let now = 1_700_000_000_000;
    __setAiBreakerClockForTests(() => now);
    let calls = 0;
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    const fetchImpl = async () => {
      calls += 1;
      return providerError(400, PROVIDER_TEXT);
    };
    try {
      await assert.rejects(() => callClaude(fetchImpl), (err) => {
        assert.equal(err.code, 'ai-unavailable');
        assert.equal(err.status, 503);
        assert.equal(err.message, AI_UNAVAILABLE_MESSAGE);
        assert.equal(err.message.includes(PROVIDER_TEXT), false);
        assert.equal(err.message.includes('credit balance'), false);
        assert.equal(err.providerStatus, 400);
        assert.equal(Object.keys(err).includes('providerStatus'), false);
        return true;
      });
      assert.equal(calls, 1);
      assert.equal(aiBreakerState().open, true);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /^\[claude\] ai-unavailable until \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \(provider status 400\)$/);
      assert.equal(warnings[0].includes(PROVIDER_TEXT), false);
      assert.equal(warnings[0].includes('credit balance'), false);
      assert.equal(warnings[0].includes(REQUEST_MARKER), false);

      now += 14 * 60 * 1000;
      await assert.rejects(() => callClaude(fetchImpl), (err) => {
        assert.equal(err.code, 'ai-unavailable');
        assert.equal(err.message, AI_UNAVAILABLE_MESSAGE);
        assert.equal(err.message.includes(PROVIDER_TEXT), false);
        return true;
      });
      assert.equal(calls, 1, 'the open breaker must not call the provider');
      assert.equal(warnings.length, 1, 'one warn per trip');
    } finally {
      console.warn = originalWarn;
    }
  });

  test('a successful call after 15 minutes resets the breaker', async () => {
    let now = 1_700_000_000_000;
    __setAiBreakerClockForTests(() => now);
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return calls === 1 ? providerError(400, PROVIDER_TEXT) : okMessage();
    };
    await assert.rejects(() => callClaude(fetchImpl), (err) => err.code === 'ai-unavailable');
    now += FIFTEEN_MIN;
    const out = await callClaude(fetchImpl);
    assert.equal(calls, 2);
    assert.equal(out.stopReason, 'end_turn');
    assert.equal(aiBreakerState().open, false);
    assert.equal(aiBreakerState().until, 0);
  });

  test('429 and 500 trip the breaker; a plain 400 keeps today\'s message', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      for (const status of [401, 403, 429, 500, 529]) {
        __resetAiBreakerForTests();
        let calls = 0;
        const fetchImpl = async () => {
          calls += 1;
          return providerError(status, `provider status ${status} outage`);
        };
        await assert.rejects(() => callClaude(fetchImpl), (err) => {
          assert.equal(err.code, 'ai-unavailable');
          assert.equal(err.status, 503);
          assert.equal(err.message, AI_UNAVAILABLE_MESSAGE);
          assert.equal(err.message.includes('outage'), false);
          assert.equal(err.providerStatus, status);
          return true;
        });
        assert.equal(calls, 1);
        assert.equal(aiBreakerState().open, true);
        assert.match(warnings.at(-1), new RegExp(`\\(provider status ${status}\\)$`));
      }
      assert.equal(warnings.length, 5);

      __resetAiBreakerForTests();
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        return providerError(400, 'max_tokens is too high');
      };
      await assert.rejects(() => callClaude(fetchImpl), (err) => {
        assert.equal(err.code, 'http');
        assert.equal(err.status, 502);
        assert.equal(err.message, 'max_tokens is too high');
        return true;
      });
      await assert.rejects(() => callClaude(fetchImpl), (err) => err.message === 'max_tokens is too high');
      assert.equal(calls, 2, 'a genuine 400 does not open the breaker');
      assert.equal(aiBreakerState().open, false);
      assert.equal(warnings.length, 5);
    } finally {
      console.warn = originalWarn;
    }
  });

  test('a photo is skipped and the text file still imports while the breaker is open', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'asoldi-ai-off-'));
    const savedEnv = {
      APP_DATA_DIR: process.env.APP_DATA_DIR,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    };
    const previousFetch = globalThis.fetch;
    const fetches = [];
    process.env.APP_DATA_DIR = dataDir;
    process.env.ANTHROPIC_API_KEY = 'test-not-a-real-key';
    delete process.env.DEEPSEEK_API_KEY;
    globalThis.fetch = async (input) => {
      fetches.push(String(input?.url || input));
      throw new Error('network disabled');
    };
    try {
      const png = await sharp({
        create: { width: 32, height: 24, channels: 3, background: { r: 40, g: 80, b: 120 } },
      }).png().toBuffer();
      const list = Buffer.from('Kaker\nSitronkake 90 kr\n');
      let calls = 0;
      await assert.rejects(
        () => callClaude(async () => {
          calls += 1;
          return providerError(400, PROVIDER_TEXT);
        }),
        (err) => err.code === 'ai-unavailable',
      );
      assert.equal(calls, 1);
      assert.equal(aiBreakerState().open, true);

      const photo = await extractIngestText({ buffer: png, originalName: 'meny.png', mimeType: 'image/png' });
      assert.equal(photo.text, '');
      assert.equal(photo.note, PHOTO_NOTE);

      const ingested = await ingestProductSources({
        files: [
          { originalName: 'meny.png', mimeType: 'image/png', buffer: png },
          { originalName: 'kaker.txt', mimeType: 'text/plain', buffer: list },
        ],
      });
      assert.ok(titlesOf(ingested.catalogs).includes('Sitronkake'), JSON.stringify(ingested.catalogs));
      assert.deepEqual(ingested.notes, [PHOTO_NOTE]);
      assert.notEqual(ingested.status, 'failed');

      const portal = await import('../data/client-portal.js');
      const { getJobForUser, handleAssistantChat } = await import('../lib/ai-assistant/service.js');
      portal.upsertClientProfile('ai-off-user', { businessName: 'Fjordkake', email: 'fjordkake@example.com' });
      const reply = await handleAssistantChat('ai-off-user', {
        files: [
          { originalName: 'meny.png', mimeType: 'image/png', buffer: png },
          { originalName: 'kaker.txt', mimeType: 'text/plain', buffer: list },
        ],
      });
      assert.ok(reply.jobId);
      let job = null;
      for (let i = 0; i < 50; i += 1) {
        job = getJobForUser(reply.jobId, 'ai-off-user');
        if (job?.status === 'done' || job?.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      assert.equal(job?.status, 'done', job?.error || JSON.stringify(job));
      assert.notEqual(job.status, 'failed');
      assert.equal(job.error || '', '');
      assert.match(job.assistantMessage, /Sitronkake|produkt/);
      assert.ok(job.assistantMessage.includes(PHOTO_NOTE), job.assistantMessage);
      assert.ok(titlesOf(job.catalogs).includes('Sitronkake'), JSON.stringify(job.catalogs));
      assert.deepEqual(fetches.filter((url) => /anthropic|deepseek|generativelanguage|openai/i.test(url)), []);
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a genuine photo error is not turned into a skip', async () => {
    const savedKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-not-a-real-key';
    const previousFetch = globalThis.fetch;
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } },
    }).png().toBuffer();
    globalThis.fetch = async () => providerError(400, 'max_tokens is too high');
    try {
      await assert.rejects(
        () => extractIngestText({
          buffer: png,
          originalName: 'meny.png',
          mimeType: 'image/png',
        }),
        (err) => {
          assert.equal(err.code, 'http');
          assert.equal(err.message, 'max_tokens is too high');
          return true;
        },
      );
      assert.equal(aiBreakerState().open, false);
    } finally {
      globalThis.fetch = previousFetch;
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedKey;
    }
  });
});
