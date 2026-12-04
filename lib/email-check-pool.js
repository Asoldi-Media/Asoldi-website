/**
 * A small pool of worker threads for the mail checks (lib/email-check-worker.js): each request's checks
 * run as one job off the event loop, with a hard deadline.
 *
 *   run(job, { deadlineMs, key, inlineOk }) → Promise of one of
 *     { status: 'done', result, ms }       the job's answer and its time in the worker
 *     { status: 'killed', ms, stages }     past `deadlineMs` (or the worker died): the worker was
 *                                          terminated and replaced; ms is the full deadline, stages
 *                                          what the job reported before (see the worker)
 *     { status: 'busy', retryAfter }       every worker busy and `queue` jobs already waiting, or
 *                                          `perKeyQueue` jobs of the same `key` (a site) waiting,
 *                                          or this job waited `maxWaitMs` without a worker, or the
 *                                          pool runs in this thread and the job is not `inlineOk` (s)
 *
 * At most `size` workers run, one job each; up to `queue` more jobs wait, at most `perKeyQueue` of
 * them for one key, so one site cannot fill the queue for every other. Waiting jobs are taken fairly
 * between keys (the key with the fewest jobs taken first), in order within a key. A job's
 * deadline starts when a ready worker takes it (a new worker first loads and warms its modules).
 * Workers start when the first job comes and stay; an idle worker does not keep the process alive.
 *
 * When workers cannot start (twice in a row), the pool checks in this thread for a minute
 * (START_RETRY_MS, then it tries workers again): only jobs marked `inlineOk` run, through
 * `fallback(job)` with the checks' own CPU budget as the only limit, and every other job is answered
 * busy. Entering that mode is logged as an error; the first worker that is ready afterwards (and the
 * very first one) is logged. stats() shows the counts and whether the pool is inline now.
 */
import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./email-check-worker.js', import.meta.url);
const START_TIMEOUT_MS = 20_000;
export const START_RETRY_MS = 60_000;

export function createCheckPool({
  size = 2,
  queue = 8,
  perKeyQueue = Infinity,
  deadlineMs = 1000,
  maxWaitMs = 10_000,
  fallback = null,
  workerUrl = WORKER_URL,
  resourceLimits = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
  now = () => Date.now(),
  log = console,
} = {}) {
  const slots = new Set();
  const waiting = [];
  const served = new Map();
  let nextId = 1;
  let startFailures = 0;
  let inlineUntil = 0;
  let readyLogged = false;
  let closed = false;
  const counts = { started: 0, killed: 0, done: 0, busy: 0, inline: 0, inlinePeriods: 0 };

  const running = () => [...slots].filter((slot) => slot.job).length;
  const inlineNow = () => now() < inlineUntil;
  const inlineRetryAfter = () => Math.max(1, Math.ceil((inlineUntil - now()) / 1000));

  function spawn() {
    const slot = { worker: null, ready: false, job: null, timer: null, startTimer: null };
    try {
      slot.worker = new Worker(workerUrl, { workerData: { emailCheckWorker: true }, resourceLimits });
    } catch {
      noteStartFailure();
      return null;
    }
    counts.started += 1;
    slots.add(slot);
    slot.worker.unref();
    slot.startTimer = setTimeout(() => {
      if (!slot.ready) lose(slot, true);
    }, START_TIMEOUT_MS);
    slot.startTimer.unref();
    slot.worker.on('message', (message) => {
      if (message?.ready) {
        slot.ready = true;
        startFailures = 0;
        clearTimeout(slot.startTimer);
        if (!readyLogged) {
          readyLogged = true;
          log.log('[email-check-pool] mail checks run in worker threads');
        }
        pump();
        // A ready worker with nothing to do does not keep the process alive.
        if (!slot.job) slot.worker.unref();
        return;
      }
      const job = slot.job;
      if (!job || message?.id !== job.id) return;
      if (message.stage) {
        Object.assign(job.stages, message.stage);
        return;
      }
      finish(slot);
      if (message.error) job.resolve({ status: 'killed', ms: job.deadlineMs, stages: job.stages, error: message.error });
      else {
        counts.done += 1;
        job.resolve({ status: 'done', result: message.result, ms: Number(message.result?.ms) || 0 });
      }
      pump();
    });
    slot.worker.on('error', () => lose(slot, !slot.ready));
    slot.worker.on('exit', () => lose(slot, !slot.ready));
    return slot;
  }

  function noteStartFailure() {
    startFailures += 1;
    if (startFailures < 2 || inlineNow()) return;
    inlineUntil = now() + START_RETRY_MS;
    startFailures = 0;
    counts.inlinePeriods += 1;
    // Logged on entering the mode (at most once a minute); the next ready worker is logged again.
    readyLogged = false;
    log.error(`[email-check-pool] worker threads do not start: mail is checked in the main thread for ${START_RETRY_MS / 1000} s (transactional mail and owner notices only; marketing mail gets 429 busy)`);
  }

  function finish(slot) {
    clearTimeout(slot.timer);
    slot.timer = null;
    slot.job = null;
    if (slot.worker) slot.worker.unref();
  }

  /** A worker that died, failed to start or was killed: its job (if any) ends as killed; a new worker takes its place. */
  function lose(slot, beforeReady) {
    if (!slots.has(slot)) return;
    slots.delete(slot);
    clearTimeout(slot.startTimer);
    const job = slot.job;
    finish(slot);
    slot.worker.terminate().catch(() => {});
    if (beforeReady) noteStartFailure();
    if (job) {
      counts.killed += 1;
      job.resolve({ status: 'killed', ms: job.deadlineMs, stages: job.stages });
    }
    if (closed) return;
    pump();
    // A killed worker is replaced at once, so the next job finds a warm one.
    if (job && slots.size < size && !inlineNow()) spawn();
  }

  function turnAway(job) {
    clearTimeout(job.waitTimer);
    counts.busy += 1;
    job.resolve({ status: 'busy', retryAfter: inlineRetryAfter() });
  }

  /** Workers cannot start: what may run here runs, the rest is busy (or, with no fallback, ends as killed). */
  function drainInline() {
    for (const job of waiting.splice(0)) {
      if (!fallback) {
        clearTimeout(job.waitTimer);
        job.resolve({ status: 'killed', ms: 0, stages: job.stages, error: 'no_worker' });
      } else if (job.inlineOk) runInline(job);
      else turnAway(job);
    }
  }

  /**
   * The next waiting job, shared fairly between keys: the earliest job of the key that has had the
   * fewest jobs taken since it last had none waiting, so a site's burst does not hold other sites back.
   */
  function nextJob() {
    let best = 0;
    let bestServed = Infinity;
    for (let k = 0; k < waiting.length; k += 1) {
      const n = served.get(waiting[k].key) || 0;
      if (n < bestServed) {
        best = k;
        bestServed = n;
        if (n === 0) break;
      }
    }
    const [job] = waiting.splice(best, 1);
    if (waiting.some((entry) => entry.key === job.key)) served.set(job.key, bestServed + 1);
    else served.delete(job.key);
    return job;
  }

  function pump() {
    if (closed) return;
    if (inlineNow()) {
      drainInline();
      return;
    }
    for (const slot of slots) {
      if (!waiting.length) return;
      if (!slot.ready || slot.job) continue;
      const job = nextJob();
      clearTimeout(job.waitTimer);
      slot.job = job;
      slot.worker.ref();
      slot.timer = setTimeout(() => lose(slot, false), job.deadlineMs);
      slot.worker.postMessage({ id: job.id, job: job.job });
    }
    // Start a worker for jobs still waiting, up to `size` (a killed one is replaced here as well).
    let starting = [...slots].filter((slot) => !slot.ready).length;
    while (waiting.length > starting && slots.size < size && !inlineNow()) {
      const slot = spawn();
      if (!slot) break;
      slot.worker.ref();
      starting += 1;
    }
    // No worker could be started at all.
    if (waiting.length && (inlineNow() || !slots.size)) drainInline();
  }

  function runInline(job) {
    clearTimeout(job.waitTimer);
    counts.inline += 1;
    Promise.resolve()
      .then(() => fallback(job.job))
      .then((result) => job.resolve({ status: 'done', result, ms: Number(result?.ms) || 0, inline: true }))
      .catch(() => job.resolve({ status: 'killed', ms: job.deadlineMs, stages: job.stages }));
  }

  function run(job, options = {}) {
    const inlineOk = options.inlineOk === true;
    if (closed) return Promise.resolve({ status: 'busy', retryAfter: 1 });
    if (inlineNow() && fallback && !inlineOk) {
      counts.busy += 1;
      return Promise.resolve({ status: 'busy', retryAfter: inlineRetryAfter() });
    }
    const key = options.key === undefined || options.key === null ? null : String(options.key);
    let sameKey = 0;
    if (key !== null) for (const entry of waiting) if (entry.key === key) sameKey += 1;
    if (running() + waiting.length >= size + queue || sameKey >= perKeyQueue) {
      counts.busy += 1;
      return Promise.resolve({ status: 'busy', retryAfter: 1 });
    }
    return new Promise((resolve) => {
      const ms = Number.isFinite(options.deadlineMs) ? options.deadlineMs : deadlineMs;
      const entry = { id: nextId++, job, stages: {}, resolve, deadlineMs: ms, waitTimer: null, key, inlineOk };
      waiting.push(entry);
      pump();
      if (waiting.includes(entry)) {
        // A job that finds no worker in time is turned away (busy), so no request waits long.
        entry.waitTimer = setTimeout(() => {
          const at = waiting.indexOf(entry);
          if (at < 0) return;
          waiting.splice(at, 1);
          counts.busy += 1;
          resolve({ status: 'busy', retryAfter: 1 });
        }, maxWaitMs);
        entry.waitTimer.unref();
      }
    });
  }

  /** Stops every worker; waiting jobs end as busy. */
  async function close() {
    closed = true;
    for (const job of waiting.splice(0)) {
      clearTimeout(job.waitTimer);
      job.resolve({ status: 'busy', retryAfter: 1 });
    }
    await Promise.all([...slots].map((slot) => {
      slots.delete(slot);
      clearTimeout(slot.timer);
      clearTimeout(slot.startTimer);
      if (slot.job) slot.job.resolve({ status: 'killed', ms: slot.job.deadlineMs, stages: slot.job.stages });
      return slot.worker.terminate().catch(() => {});
    }));
  }

  return {
    run,
    close,
    deadlineMs,
    stats: () => ({
      ...counts,
      size,
      queue,
      perKeyQueue: Number.isFinite(perKeyQueue) ? perKeyQueue : null,
      workers: slots.size,
      ready: [...slots].filter((slot) => slot.ready).length,
      running: running(),
      waiting: waiting.length,
      inlineMode: inlineNow(),
      inlineUntil: inlineNow() ? new Date(inlineUntil).toISOString() : null,
    }),
  };
}
