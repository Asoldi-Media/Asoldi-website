/**
 * A small pool of worker threads for the mail checks (lib/email-check-worker.js): each request's checks
 * run as one job off the event loop, with a hard deadline.
 *
 *   run(job, { deadlineMs }) → Promise of one of
 *     { status: 'done', result, ms }       the job's answer and its time in the worker
 *     { status: 'killed', ms, stages }     past `deadlineMs` (or the worker died): the worker was
 *                                          terminated and replaced; ms is the full deadline, stages
 *                                          what the job reported before (see the worker)
 *     { status: 'busy', retryAfter }       every worker busy and `queue` jobs already waiting, or
 *                                          this job waited `maxWaitMs` without a worker (s)
 *
 * At most `size` workers run, one job each; up to `queue` more jobs wait, in order. A job's deadline
 * starts when a ready worker takes it (a new worker first loads and warms its modules). Workers start
 * when the first job comes and stay; an idle worker does not keep the process alive. A worker that
 * cannot start (twice in a row) sends the jobs to `fallback(job)` in this thread for a minute, so mail
 * is still checked (with the checks' own CPU budget as the only limit).
 */
import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./email-check-worker.js', import.meta.url);
const START_TIMEOUT_MS = 20_000;
const START_RETRY_MS = 60_000;

export function createCheckPool({
  size = 2,
  queue = 8,
  deadlineMs = 1000,
  maxWaitMs = 10_000,
  fallback = null,
  workerUrl = WORKER_URL,
  resourceLimits = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
} = {}) {
  const slots = new Set();
  const waiting = [];
  let nextId = 1;
  let startFailures = 0;
  let inlineUntil = 0;
  let closed = false;
  const counts = { started: 0, killed: 0, done: 0, busy: 0, inline: 0 };

  const running = () => [...slots].filter((slot) => slot.job).length;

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
    if (startFailures >= 2) inlineUntil = Date.now() + START_RETRY_MS;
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
    if (job && slots.size < size && Date.now() >= inlineUntil) spawn();
  }

  function pump() {
    if (closed) return;
    // Workers that cannot start: the waiting jobs run here.
    if (Date.now() < inlineUntil) {
      if (fallback) while (waiting.length) runInline(waiting.shift());
      else for (const job of waiting.splice(0)) { clearTimeout(job.waitTimer); job.resolve({ status: 'killed', ms: 0, stages: job.stages, error: 'no_worker' }); }
      return;
    }
    for (const slot of slots) {
      if (!waiting.length) return;
      if (!slot.ready || slot.job) continue;
      const job = waiting.shift();
      clearTimeout(job.waitTimer);
      slot.job = job;
      slot.worker.ref();
      slot.timer = setTimeout(() => lose(slot, false), job.deadlineMs);
      slot.worker.postMessage({ id: job.id, job: job.job });
    }
    // Start a worker for jobs still waiting, up to `size` (a killed one is replaced here as well).
    let starting = [...slots].filter((slot) => !slot.ready).length;
    while (waiting.length > starting && slots.size < size) {
      const slot = spawn();
      if (!slot) break;
      slot.worker.ref();
      starting += 1;
    }
    if (!slots.size && waiting.length) {
      // No worker could be started at all.
      if (fallback) while (waiting.length) runInline(waiting.shift());
      else for (const job of waiting.splice(0)) { clearTimeout(job.waitTimer); job.resolve({ status: 'killed', ms: 0, stages: job.stages, error: 'no_worker' }); }
    }
  }

  function runInline(job) {
    clearTimeout(job.waitTimer);
    counts.inline += 1;
    Promise.resolve()
      .then(() => fallback(job.job))
      .then((result) => job.resolve({ status: 'done', result, ms: Number(result?.ms) || 0 }))
      .catch(() => job.resolve({ status: 'killed', ms: job.deadlineMs, stages: job.stages }));
  }

  /** `options.deadlineMs` overrides the pool's deadline for this job. */
  function run(job, options = {}) {
    if (closed) return Promise.resolve({ status: 'busy', retryAfter: 1 });
    if (running() + waiting.length >= size + queue) {
      counts.busy += 1;
      return Promise.resolve({ status: 'busy', retryAfter: 1 });
    }
    return new Promise((resolve) => {
      const ms = Number.isFinite(options.deadlineMs) ? options.deadlineMs : deadlineMs;
      const entry = { id: nextId++, job, stages: {}, resolve, deadlineMs: ms, waitTimer: null };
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
    stats: () => ({ ...counts, workers: slots.size, ready: [...slots].filter((slot) => slot.ready).length, running: running(), waiting: waiting.length }),
  };
}
