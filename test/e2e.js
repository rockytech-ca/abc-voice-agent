/**
 * End-to-end test: fake ElevenLabs tool calls -> backend -> queue -> bot -> mock ARI widget.
 *   TEST_DATABASE_URL=postgresql://... CHROMIUM_PATH=/usr/bin/google-chrome node test/e2e.js
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startMockAri } from './mock-ari.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.TEST_DATABASE_URL;
if (!DB) throw new Error('Set TEST_DATABASE_URL');
const PORT = 3999;
const BASE = `http://localhost:${PORT}`;
const SECRET = 'test-secret-123';
const ADMIN = 'admin-test-456';

const env = {
  ...process.env,
  ENV_FILE: '/nonexistent',
  PORT: String(PORT),
  DATABASE_URL: DB,
  AGENT_TOOL_SECRET: SECRET,
  ADMIN_TOKEN: ADMIN,
  ARI_BOOKING_URL: 'http://localhost:4101/book',
  ARI_IFRAME_SELECTOR: 'iframe#ari-booking',
  ARI_FLOW_FILE: 'test/mock-ari-flow.json',
  ARI_DRY_RUN: 'false',
  ARI_SERVICES: 'Oil Change,Tire Change,Brake Inspection,Diagnostics,Body Work Estimate,Other',
  ARI_PHONE_FORMAT: 'digits',
  SHOP_OPEN_DAYS: '1,2,3,4,5',
  WORKER_INTERVAL_MINUTES: '5',
  PROCESS_IMMEDIATELY: 'true',
  PUBLIC_BASE_URL: 'https://example.onrender.com',
  ELEVENLABS_API_KEY: 'x',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Async child process (spawnSync would block the mock ARI server running in this process). */
function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...env, ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

const pool = new pg.Pool({ connectionString: DB });

function weekdayOffset(days, { nextMonth = false } = {}) {
  const tz = 'America/Edmonton';
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
  const d = nextMonth ? new Date(now.getFullYear(), now.getMonth() + 1, 12) : new Date(now);
  if (!nextMonth) d.setDate(d.getDate() + days);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function nextSunday() {
  const d = new Date();
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7 || 7));
  // Local date, not toISOString(): in the evening UTC is already the next day (a Monday)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function tool(pathname, body, secret = SECRET) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Secret': secret },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function waitForStatus(reference, statuses, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const { rows } = await pool.query('SELECT * FROM voice_bookings WHERE reference = $1', [reference]);
    if (rows[0] && statuses.includes(rows[0].status)) return rows[0];
    await sleep(500);
  }
  const { rows } = await pool.query('SELECT status, last_error FROM voice_bookings WHERE reference = $1', [reference]);
  throw new Error(`${reference} never reached ${statuses}: ${JSON.stringify(rows[0])}`);
}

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

await pool.query('DROP TABLE IF EXISTS voice_bookings, voice_messages');
const mock = await startMockAri();
const server = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
server.stdout.on('data', (d) => (logs += d));
server.stderr.on('data', (d) => (logs += d));
for (let i = 0; i < 40; i++) {
  if (await fetch(`${BASE}/health`).then((r) => r.ok).catch(() => false)) break;
  await sleep(250);
}

const base = {
  customer_name: 'Jane Smith',
  callback_phone: '780-555-0123',
  email: 'jane@example.com',
  vehicle_year: 2018,
  vehicle_make: 'Ford',
  vehicle_model: 'F-150',
  service: 'Oil Change',
  issue_description: 'Squeak from the front brakes',
  caller_id: '+17805550123',
};

let firstRef;
const date1 = weekdayOffset(3);

await test('rejects a tool call without the secret', async () => {
  const r = await tool('/voice/tools/create-booking', base, 'wrong');
  assert.equal(r.status, 401);
});

await test('tells the agent the shop is closed on Sunday', async () => {
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_date: nextSunday(), preferred_time: '10:00', conversation_id: 'c0' });
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /closed on Sundays/);
});

await test('tells the agent when the time is outside hours', async () => {
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_date: date1, preferred_time: '18:30', conversation_id: 'c0' });
  assert.equal(r.json.ok, false);
  assert.match(r.json.message, /outside shop hours/);
});

await test('saves a booking and the bot enters it in the (mock) ARI widget, moving to the nearest open slot', async () => {
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_date: date1, preferred_time: '10:00', conversation_id: 'c1' });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  firstRef = r.json.reference;
  assert.match(firstRef, /^ABC-\d+$/);
  const row = await waitForStatus(firstRef, ['submitted', 'needs_review']);
  assert.equal(row.status, 'submitted', row.last_error);
  assert.equal(row.booked_slot, '9:30 AM'); // 10:00 is taken in the mock -> closest
  assert.ok(row.screenshot?.length > 1000, 'screenshot stored');
  const sub = mock.submissions.at(-1);
  assert.equal(sub.service, 'Oil Change');
  assert.equal(sub.date, date1);
  assert.equal(sub.time, '9:30 AM');
  assert.equal(sub.name, 'Jane Smith');
  assert.equal(sub.phone, '(780) 555-0123');
  assert.equal(sub.make, 'Ford');
  assert.equal(sub.model, 'F-150');
  assert.equal(sub.year, '2018');
  assert.equal(sub.email, 'jane@example.com');
  assert.match(sub.notes, new RegExp(firstRef));
});

await test('the same booking sent twice in one call is stored once', async () => {
  const r = await tool('/voice/tools/create-booking', { ...base, preferred_date: date1, preferred_time: '10:00', conversation_id: 'c1' });
  assert.equal(r.json.reference, firstRef);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM voice_bookings WHERE conversation_id = 'c1'");
  assert.equal(rows[0].n, 1);
});

await test('books next month (calendar page turn) with an unknown service going to "Other"', async () => {
  const date2 = weekdayOffset(0, { nextMonth: true });
  const r = await tool('/voice/tools/create-booking', {
    ...base, customer_name: 'Raj Patel', callback_phone: '', email: '', vehicle_year: 0, vehicle_model: '',
    service: 'Windshield chip repair', preferred_date: date2, preferred_time: '2:30 pm', conversation_id: 'c2',
  });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  const row = await waitForStatus(r.json.reference, ['submitted', 'needs_review']);
  assert.equal(row.status, 'submitted', row.last_error);
  assert.equal(row.phone, '+17805550123', 'fell back to caller ID');
  const sub = mock.submissions.at(-1);
  assert.equal(sub.service, 'Other');
  assert.equal(sub.date, date2);
  assert.equal(sub.time, '2:30 PM');
  assert.match(sub.notes, /Windshield chip repair/);
});

await test('take_message stores the message', async () => {
  const r = await tool('/voice/tools/take-message', { caller_name: 'Bob', callback_phone: '7805550111', message: 'Wants a quote on a bumper', reason: 'quote', urgent: false });
  assert.equal(r.json.ok, true);
  const { rows } = await pool.query('SELECT * FROM voice_messages');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].phone, '+17805550111');
  assert.equal(rows[0].reason, 'quote');
});

await test('live support request: saved as a call-back, not a booking', async () => {
  const before = mock.submissions.length;
  const r = await tool('/voice/tools/take-message', { caller_name: 'Maria', callback_phone: '7805550177', message: 'Wants the manager', reason: 'live_support', urgent: false });
  assert.equal(r.json.ok, true);
  const { rows } = await pool.query("SELECT reason FROM voice_messages WHERE caller_name = 'Maria'");
  assert.equal(rows[0].reason, 'live_support');
  await sleep(1000);
  assert.equal(mock.submissions.length, before, 'nothing sent to ARI');
});

await test('admin page needs the password and lists bookings', async () => {
  assert.equal((await fetch(`${BASE}/admin`)).status, 401);
  const res = await fetch(`${BASE}/admin`, { headers: { Authorization: `Basic ${Buffer.from(`x:${ADMIN}`).toString('base64')}` } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes(firstRef));
  assert.ok(html.includes('Wants a quote on a bumper'));
  assert.ok(html.includes('Live support') && html.includes('Wants the manager'));
  const shot = await fetch(`${BASE}/admin/bookings/1/screenshot`, { headers: { Authorization: `Basic ${Buffer.from(`x:${ADMIN}`).toString('base64')}` } });
  assert.equal(shot.headers.get('content-type'), 'image/jpeg');
});

server.kill('SIGTERM');

await test('try-ari: calendar without date labels (header + day number), dry run', async () => {
  const out = await run(['scripts/try-ari.js', '--service', 'Diagnostics', '--time', '15:00'], {
    ARI_BOOKING_URL: 'http://localhost:4101/book?variant=plain',
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /Time slot picked: 3:00 PM/);
  assert.match(out.stdout, /Dry run/);
});

await test('try-ari: a service ARI does not list fails with a clear step message', async () => {
  const out = await run(['scripts/try-ari.js', '--service', 'Wheel Alignment'], { ARI_STEP_TIMEOUT_MS: '3000' });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /Step 3 \(click/);
});

await test('setup script builds valid ElevenLabs requests (--print, no network)', async () => {
  const out = await run(['scripts/setup-elevenlabs.js', '--print']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /POST \/v1\/convai\/tools/);
  assert.match(out.stdout, /POST \/v1\/convai\/agents\/create/);
  assert.match(out.stdout, /"dynamic_variable": "system__caller_id"/);
  assert.match(out.stdout, /"live_support"/);
  assert.match(out.stdout, /reason \\"live_support\\"/, 'prompt tells the agent when to use it');
  assert.match(out.stdout, /Monday to Friday, 8:00 AM to 5:00 PM/);
  assert.doesNotMatch(out.stdout, /\[\[/);
});

await mock.close();
await pool.end();
const failed = results.filter(([s]) => s === '✗').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) console.log('\n--- server log ---\n' + logs);
process.exit(failed ? 1 : 0);
