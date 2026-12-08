/**
 * Glue for Netlify Functions (netlify/functions/*). Same app as src/index.js, split into
 * request-sized pieces because Netlify has no always-on process:
 *
 *   api                    Express app (tool endpoints, /admin), one request at a time
 *   ari-worker-background  the ARI bot, up to 15 min; started by api right after a booking.
 *                          Retries a failed booking itself (WORKER_RETRY_DELAY_SECONDS later).
 *   ari-worker-cron        twice a day: starts the background worker if anything was left over
 *
 * Credits: Netlify Database sleeps after 5 idle minutes and bills every minute it's awake. Each
 * query wakes it for at least 5 minutes, so nothing here polls it on a timer.
 */
import fs from 'node:fs';
import inject from 'light-my-request';
// Bundled into the function: Netlify's bundler moves src/ around, so it can't be read from disk.
// Edit ari-flow.json and redeploy to change the steps.
import ariFlow from '../ari-flow.json' with { type: 'json' };
import { config } from './config.js';
import { closePool, migrate, pool, STALE_LOCK_SQL } from './db.js';
import { createApp, safeEqual } from './server.js';

export const WORKER_PATH = '/.netlify/functions/ari-worker-background';
// Background functions stop at 15 min. Stop picking up new bookings after 10, so the
// one in progress can finish.
const WORKER_BUDGET_MS = 10 * 60_000;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length']);

let schemaReady;
function ensureSchema() {
  schemaReady ??= migrate().catch((err) => {
    schemaReady = undefined; // try again on the next request
    throw err;
  });
  return schemaReady;
}

/** The site's own address. Netlify's value, not the request's Host header, since the worker secret goes there. */
function siteUrl(context) {
  const url = context?.site?.url || process.env.URL || config.publicBaseUrl;
  if (!url) throw new Error('No site URL to reach the background worker: set PUBLIC_BASE_URL');
  return url.replace(/\/+$/, '');
}

/** Starts the background worker. Resolves once Netlify has queued it (202), not when it finishes. */
export async function triggerBackgroundWorker(context) {
  const res = await fetch(siteUrl(context) + WORKER_PATH, {
    method: 'POST',
    headers: { 'x-worker-secret': config.agentToolSecret },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`background worker answered ${res.status}`);
}

/** After the response: let started work and DB cleanup finish (waitUntil keeps the response fast). */
function finish(context, work) {
  const done = Promise.allSettled(work).then(closePool);
  if (typeof context?.waitUntil === 'function') context.waitUntil(done);
  else return done;
}

// ── api: Web Request -> Express app -> Web Response ──

let siteContext; // Netlify context of the latest request: only its site URL is used, the same for every request
const starting = new Set(); // background-worker starts Netlify hasn't confirmed yet
const app = createApp({
  ready: ensureSchema,
  botSchedule: 'Bot runs right after each call, retries on its own, and checks twice a day for anything left over',
  triggerWorker: () => {
    const job = triggerBackgroundWorker(siteContext).finally(() => starting.delete(job));
    starting.add(job);
    return job;
  },
});

export async function handleHttp(req, context) {
  siteContext = context;
  try {
    const url = new URL(req.url);
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    // light-my-request runs Express without a socket (it recognizes the Express app itself, so pass it unwrapped)
    const res = await inject(app, {
      method: req.method,
      url: url.pathname + url.search,
      headers: Object.fromEntries(req.headers),
      payload: hasBody ? Buffer.from(await req.arrayBuffer()) : undefined,
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.headers)) {
      if (value == null || HOP_BY_HOP.has(name.toLowerCase())) continue;
      for (const v of [].concat(value)) headers.append(name, String(v));
    }
    const noBody = req.method === 'HEAD' || [204, 205, 304].includes(res.statusCode);
    return new Response(noBody ? null : res.rawPayload, { status: res.statusCode, headers });
  } finally {
    await finish(context, [...starting]);
  }
}

// ── ari-worker-background ──

export async function handleWorker(req) {
  if (!config.agentToolSecret || !safeEqual(req.headers.get('x-worker-secret'), config.agentToolSecret)) {
    console.warn('[worker] refused a start without the right x-worker-secret');
    return;
  }
  const deadline = Date.now() + WORKER_BUDGET_MS;
  try {
    await ensureSchema();
    const { runOnce } = await import('./worker.js');
    // One booking claimed at a time, so nothing is left half-done when the time budget runs out.
    // On Netlify the file isn't on disk (bundled); locally/in tests ARI_FLOW_FILE is read as usual
    const flow = fs.existsSync(config.ari.flowFile) ? undefined : ariFlow;
    const summary = await runOnce({ deadline, batchSize: 1, flow, retryDelayMs: config.worker.retryDelaySeconds * 1000 });
    console.log('[worker] run finished', JSON.stringify(summary));
  } finally {
    await closePool();
  }
}

// ── ari-worker-cron ──

export async function handleCron(context) {
  try {
    await ensureSchema();
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM voice_bookings WHERE status = 'pending' OR (${STALE_LOCK_SQL})`,
    );
    if (!rows[0].n) return;
    console.log(`[cron] ${rows[0].n} booking(s) waiting for ARI, starting the worker`);
    await triggerBackgroundWorker(context);
  } finally {
    await closePool();
  }
}
