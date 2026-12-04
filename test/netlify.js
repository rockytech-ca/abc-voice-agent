/**
 * Netlify test: calls the three Netlify functions in this process the way Netlify does, with a
 * browser on a debugging port standing in for Browserless and the stand-in ARI widget.
 *   TEST_DATABASE_URL=postgresql://... CHROMIUM_PATH=/usr/bin/google-chrome node test/netlify.js
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { startMockAri } from './mock-ari.js';

const DB = process.env.TEST_DATABASE_URL;
if (!DB) throw new Error('Set TEST_DATABASE_URL');
const SITE = 'http://127.0.0.1:3998'; // plays the Netlify site (routes the background-function call)
const CDP_PORT = 9339; // plays Browserless
const SECRET = 'test-secret-123';
const ADMIN = 'admin-test-456';

Object.assign(process.env, {
  ENV_FILE: '/nonexistent',
  DATABASE_URL: DB,
  AGENT_TOOL_SECRET: SECRET,
  ADMIN_TOKEN: ADMIN,
  ARI_BOOKING_URL: 'http://localhost:4101/book',
  ARI_IFRAME_SELECTOR: 'iframe#ari-booking',
  ARI_FLOW_FILE: 'test/mock-ari-flow.json',
  ARI_DRY_RUN: 'false',
  ARI_SERVICES: 'Oil Change,Tire Change,Brake Inspection,Diagnostics,Body Work Estimate,Other',
  SHOP_OPEN_DAYS: '1,2,3,4,5',
  PROCESS_IMMEDIATELY: 'true',
  MAX_ATTEMPTS: '3',
  BROWSER_WS_ENDPOINT: `http://127.0.0.1:${CDP_PORT}`,
  PUBLIC_BASE_URL: '',
});
// After the env is set: config reads it when loaded.
const { handleCron, handleHttp, handleWorker, WORKER_PATH } = await import('../src/netlify.js');
const { config } = await import('../src/config.js');
const { chromium } = await import('playwright');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pool = new pg.Pool({ connectionString: DB });

// ── fake Netlify: context.waitUntil + background function routing ──
let afterResponse = []; // what Netlify keeps running after a response (context.waitUntil)
let workerRuns = []; // background function invocations
let workerStarts = 0;
const context = { site: { url: SITE }, waitUntil: (p) => afterResponse.push(p) };

const site = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === WORKER_PATH) {
    res.writeHead(202).end(); // Netlify answers a background function at once, then runs it
    workerStarts++;
    const headers = { 'x-worker-secret': req.headers['x-worker-secret'] ?? '' };
    workerRuns.push(handleWorker(new Request(SITE + WORKER_PATH, { method: 'POST', headers })));
  } else {
    res.writeHead(404).end();
  }
});
await new Promise((r) => site.listen(new URL(SITE).port, '127.0.0.1', r));

/** Waits for everything a request or cron run set off: the trigger, then the bot runs. */
async function settle() {
  while (afterResponse.length || workerRuns.length) {
    const batch = [...afterResponse, ...workerRuns];
    afterResponse = [];
    workerRuns = [];
    await Promise.all(batch);
  }
}

function call(pathname, { method = 'GET', headers = {}, body } = {}) {
  return handleHttp(new Request(SITE + pathname, { method, headers, body }), context);
}
const adminHeaders = { Authorization: `Basic ${Buffer.from(`x:${ADMIN}`).toString('base64')}` };
async function tool(pathname, body, secret = SECRET) {
  const res = await call(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Secret': secret },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const booking = async (reference) =>
  (await pool.query('SELECT * FROM voice_bookings WHERE reference = $1', [reference])).rows[0];

function weekday(daysOut) {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Edmonton' }));
  d.setDate(d.getDate() + daysOut);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const base = {
  customer_name: 'Jane Smith',
  callback_phone: '780-555-0123',
  vehicle_year: 2018,
  vehicle_make: 'Ford',
  vehicle_model: 'F-150',
  service: 'Oil Change',
  issue_description: 'Squeak from the front brakes',
  preferred_date: weekday(3),
  caller_id: '+17805550123',
};

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(['✓', name]);
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push(['✗', name]);
    console.error(`✗ ${name}\n  ${err.stack}`);
  }
}

// ── stand-ins: ARI widget + a hosted browser ──
await pool.query('DROP TABLE IF EXISTS voice_bookings, voice_messages');
const mock = await startMockAri();
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abc-cdp-'));
const browserProcess = spawn(
  process.env.CHROMIUM_PATH || chromium.executablePath(),
  ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', 'about:blank'],
  { stdio: 'ignore' },
);
for (let i = 0; i < 80; i++) {
  if (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.ok).catch(() => false)) break;
  await sleep(250);
}

// ── tests ──
let firstRef;

await test('api: /health answers', async () => {
  const res = await call('/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

await test('api: refuses a tool call without the secret', async () => {
  assert.equal((await tool('/voice/tools/create-booking', base, 'wrong')).status, 401);
});

await test('api: a booking starts the background worker, which enters it in ARI through the hosted browser', async () => {
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_time: '10:00', conversation_id: 'n1' });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  firstRef = r.json.reference;
  await settle();
  const row = await booking(firstRef);
  assert.equal(row.status, 'submitted', row.last_error);
  assert.equal(row.booked_slot, '9:30 AM'); // 10:00 is taken in the mock -> closest
  assert.equal(mock.submissions.at(-1).name, 'Jane Smith');
});

await test('api: tool errors come back as a message for the agent', async () => {
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_time: '18:30', conversation_id: 'n0' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /outside shop hours/);
});

await test('api: take_message', async () => {
  const r = await tool('/voice/tools/take-message', { caller_name: 'Bob', callback_phone: '7805550111', message: 'Wants a bumper quote' });
  assert.equal(r.json.ok, true);
});

await test('api: admin page, screenshot (binary) and "Run bot now"', async () => {
  assert.equal((await call('/admin')).status, 401);
  const page = await call('/admin', { headers: adminHeaders });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(firstRef) && html.includes('Wants a bumper quote'));

  const { id } = await booking(firstRef);
  const shot = await call(`/admin/bookings/${id}/screenshot`, { headers: adminHeaders });
  assert.equal(shot.headers.get('content-type'), 'image/jpeg');
  const bytes = Buffer.from(await shot.arrayBuffer());
  assert.ok(bytes.length > 1000 && bytes[0] === 0xff && bytes[1] === 0xd8, 'a real JPEG');

  const startsBefore = workerStarts;
  const runNow = await call('/admin/run-worker', { method: 'POST', headers: adminHeaders });
  assert.equal(runNow.status, 303);
  assert.equal(runNow.headers.get('location'), '/admin');
  await settle();
  assert.equal(workerStarts, startsBefore + 1, '"Run bot now" started the background worker');
});

config.worker.processImmediately = false; // from here on, bookings wait for the cron

await test('background worker refuses a start without the secret', async () => {
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_time: '14:00', conversation_id: 'n2' });
  await handleWorker(new Request(SITE + WORKER_PATH, { method: 'POST' }));
  assert.equal((await booking(r.json.reference)).status, 'pending');
});

await test('cron: picks up the waiting booking', async () => {
  await handleCron(context);
  await settle();
  const rows = (await pool.query("SELECT status FROM voice_bookings WHERE conversation_id = 'n2'")).rows;
  assert.equal(rows[0].status, 'submitted');
});

await test('cron: does nothing when the queue is empty', async () => {
  await handleCron(context);
  assert.equal(workerRuns.length, 0);
});

await test('hosted browser down: the booking goes back to the queue, then to "needs review" (never stuck)', async () => {
  config.browser.wsEndpoint = 'http://127.0.0.1:9'; // nothing listens there
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_time: '15:00', conversation_id: 'n3' });
  await handleCron(context);
  await settle();
  let row = await booking(r.json.reference);
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 1);
  assert.match(row.last_error, /Couldn't start the ARI bot's browser/);
  for (let i = 0; i < 2; i++) {
    await handleCron(context);
    await settle();
  }
  row = await booking(r.json.reference);
  assert.equal(row.status, 'needs_review');
  assert.equal(row.attempts, 3);
});

// ── cleanup ──
browserProcess.kill();
site.close();
await mock.close();
await pool.end();
await sleep(500);
try {
  fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
} catch {
  // Windows can hold the browser profile a little longer; it's in the temp folder anyway
}
const failed = results.filter(([s]) => s === '✗').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
