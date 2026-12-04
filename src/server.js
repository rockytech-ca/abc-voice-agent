import crypto from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { pool } from './db.js';
import { formatDateLong, formatTime12, normalizePhone, validateBooking } from './booking.js';
import { sendAlert } from './alerts.js';

export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** ElevenLabs sends the shared secret in X-Agent-Secret on every tool call. */
function agentAuth(req, res, next) {
  if (!config.agentToolSecret) return res.status(503).json({ ok: false, message: 'Server is missing AGENT_TOOL_SECRET.' });
  if (!safeEqual(req.get('x-agent-secret'), config.agentToolSecret)) return res.status(401).json({ ok: false, message: 'Unauthorized' });
  next();
}

/** Browser login for /admin: any username, password = ADMIN_TOKEN. */
function adminAuth(req, res, next) {
  const [scheme, encoded] = (req.get('authorization') ?? '').split(' ');
  const password = scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':') : '';
  if (config.adminToken && safeEqual(password, config.adminToken)) return next();
  res.set('WWW-Authenticate', 'Basic realm="ABC voice agent"').status(401).send('Login required');
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Loaded on first use, so serving a tool call never waits for Playwright to load.
const runBotInProcess = () => import('./worker.js').then((w) => w.kick());

/**
 * triggerWorker: starts the ARI bot without waiting for it. Default = in this process (local, Docker/Render).
 *   Netlify passes one that calls the background function instead.
 * ready: optional async check run before every request (Netlify: make sure the tables exist).
 */
export function createApp({ triggerWorker = runBotInProcess, ready } = {}) {
  const startBot = () => {
    const failed = (e) => console.error('[worker] could not start the bot:', e);
    try {
      Promise.resolve(triggerWorker()).catch(failed);
    } catch (e) {
      failed(e);
    }
  };
  const app = express();
  app.disable('x-powered-by');
  if (ready) app.use(async (_req, _res, next) => {
    await ready();
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  // ── Tool: create_booking (called by the ElevenLabs agent mid-call) ──
  app.post('/voice/tools/create-booking', agentAuth, async (req, res) => {
    const { errors, value } = validateBooking(req.body ?? {});
    if (errors.length) {
      // 200 on purpose: the agent reads "message" and fixes it with the caller
      return res.json({ ok: false, message: errors.join(' ') });
    }
    const cols = Object.keys(value);
    const inserted = await pool.query(
      `INSERT INTO voice_bookings (${cols.join(', ')})
       VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT (conversation_id, payload_hash) WHERE conversation_id IS NOT NULL DO NOTHING
       RETURNING id, reference`,
      cols.map((c) => value[c]),
    );
    let row = inserted.rows[0];
    if (!row) {
      // Same call sent the same booking twice (agent retry) -> return the original
      row = (await pool.query(
        'SELECT id, reference FROM voice_bookings WHERE conversation_id = $1 AND payload_hash = $2',
        [value.conversation_id, value.payload_hash],
      )).rows[0];
    }
    console.log(`[tool] booking ${row.reference}: ${value.customer_name}, ${value.service}, ${value.preferred_date} ${value.preferred_time}`);
    if (config.worker.processImmediately) startBot();

    const when = `${formatDateLong(value.preferred_date)} at ${formatTime12(value.preferred_time)}`;
    res.json({
      ok: true,
      reference: row.reference,
      message:
        `Booking request saved for ${when} (${value.service}). Reference ${row.reference}. ` +
        'Tell the caller the shop will confirm the time by phone or text. If that exact time is taken, the shop will offer the closest one.',
    });
  });

  // ── Tool: take_message (anything the agent can't handle) ──
  app.post('/voice/tools/take-message', agentAuth, async (req, res) => {
    const b = req.body ?? {};
    const message = String(b.message ?? '').trim().slice(0, 2000);
    if (!message) return res.json({ ok: false, message: 'What message should I pass on?' });
    const phone = normalizePhone(b.callback_phone) ?? normalizePhone(b.caller_id);
    const name = String(b.caller_name ?? '').trim().slice(0, 100) || null;
    const urgent = b.urgent === true || b.urgent === 'true';
    const { rows } = await pool.query(
      `INSERT INTO voice_messages (caller_name, phone, message, urgent, caller_id, conversation_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [name, phone?.e164 ?? null, message, urgent, b.caller_id || null, b.conversation_id || null],
    );
    const sent = await sendAlert(
      `${urgent ? 'URGENT ' : ''}Phone message for ${config.shop.name} from ${name ?? 'caller'} (${phone?.e164 ?? 'no number'}): ${message}`,
      { type: 'voice_message', id: rows[0].id },
    );
    if (sent) await pool.query('UPDATE voice_messages SET alerted = true WHERE id = $1', [rows[0].id]);
    res.json({ ok: true, message: 'Message saved. Tell the caller someone from the shop will call them back.' });
  });

  // ── Admin page: watch bookings land and get pushed into ARI ──
  app.get('/admin', adminAuth, async (_req, res) => {
    const bookings = (await pool.query(
      `SELECT id, reference, status, customer_name, phone, email, vehicle_year, vehicle_make, vehicle_model,
              service, to_char(preferred_date, 'YYYY-MM-DD') AS preferred_date, preferred_time, notes,
              booked_slot, attempts, last_error, screenshot IS NOT NULL AS has_shot, created_at
         FROM voice_bookings ORDER BY created_at DESC LIMIT 100`,
    )).rows;
    const messages = (await pool.query('SELECT * FROM voice_messages ORDER BY created_at DESC LIMIT 50')).rows;
    const fmt = (d) => new Date(d).toLocaleString('en-CA', { timeZone: config.shop.timezone, dateStyle: 'medium', timeStyle: 'short' });
    const badge = { pending: '#8a6d00', processing: '#1f5fbf', submitted: '#1d7a3a', dry_run: '#5b4bb7', needs_review: '#b3261e', cancelled: '#666' };

    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="15">
<title>${esc(config.shop.name)} · phone bookings</title>
<style>
 body{font:14px/1.4 system-ui,sans-serif;margin:24px;color:#1b1b1b;background:#fafafa}
 h1{font-size:20px;margin:0 0 4px} .sub{color:#666;margin-bottom:20px}
 table{border-collapse:collapse;width:100%;background:#fff;margin-bottom:28px}
 th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top}
 th{font-size:12px;text-transform:uppercase;color:#666;letter-spacing:.03em}
 .b{color:#fff;border-radius:10px;padding:2px 8px;font-size:12px;white-space:nowrap}
 .err{color:#b3261e;font-size:12px;max-width:340px} button{cursor:pointer}
 form{display:inline}
</style></head><body>
<h1>${esc(config.shop.name)} · AI phone bookings</h1>
<div class="sub">Bot runs every ${config.worker.intervalMinutes} min${config.worker.processImmediately ? ' and right after each call' : ''} ·
ARI dry run: <b>${config.ari.dryRun ? 'ON (fills the form, does not submit)' : 'off'}</b> · page refreshes every 15 s
<form method="post" action="/admin/run-worker"><button>Run bot now</button></form></div>
<table><tr><th>Ref</th><th>Received</th><th>Customer</th><th>Vehicle / service</th><th>Asked for</th><th>Status</th><th></th></tr>
${bookings.map((b) => `<tr>
 <td>${esc(b.reference)}</td><td>${esc(fmt(b.created_at))}</td>
 <td>${esc(b.customer_name)}<br>${esc(b.phone)}${b.email ? `<br>${esc(b.email)}` : ''}</td>
 <td>${esc([b.vehicle_year, b.vehicle_make, b.vehicle_model].filter(Boolean).join(' '))}<br><b>${esc(b.service)}</b>${b.notes ? `<br><small>${esc(b.notes)}</small>` : ''}</td>
 <td>${esc(formatDateLong(b.preferred_date))}<br>${esc(formatTime12(b.preferred_time))}${b.booked_slot ? `<br><small>ARI slot: ${esc(b.booked_slot)}</small>` : ''}</td>
 <td><span class="b" style="background:${badge[b.status] ?? '#666'}">${esc(b.status.replace('_', ' '))}</span><br><small>tries: ${b.attempts}</small>
   ${b.last_error ? `<div class="err">${esc(b.last_error)}</div>` : ''}</td>
 <td>${b.has_shot ? `<a href="/admin/bookings/${b.id}/screenshot" target="_blank">screenshot</a><br>` : ''}
   ${['needs_review', 'dry_run', 'pending'].includes(b.status) ? `<form method="post" action="/admin/bookings/${b.id}/retry"><button>Retry</button></form>` : ''}
   ${b.status !== 'submitted' && b.status !== 'cancelled' ? `<form method="post" action="/admin/bookings/${b.id}/cancel"><button>Cancel</button></form>` : ''}</td>
</tr>`).join('') || '<tr><td colspan="7">No phone bookings yet.</td></tr>'}
</table>
<h1>Messages</h1>
<table><tr><th>Received</th><th>From</th><th>Message</th></tr>
${messages.map((m) => `<tr><td>${esc(fmt(m.created_at))}</td><td>${esc(m.caller_name ?? '')}<br>${esc(m.phone ?? '')}</td>
<td>${m.urgent ? '<b>URGENT</b> ' : ''}${esc(m.message)}</td></tr>`).join('') || '<tr><td colspan="3">No messages.</td></tr>'}
</table></body></html>`);
  });

  app.get('/admin/bookings/:id/screenshot', adminAuth, async (req, res) => {
    const { rows } = await pool.query('SELECT screenshot FROM voice_bookings WHERE id = $1', [Number(req.params.id) || 0]);
    if (!rows[0]?.screenshot) return res.status(404).send('No screenshot');
    res.type('image/jpeg').send(rows[0].screenshot);
  });

  app.post('/admin/bookings/:id/retry', adminAuth, async (req, res) => {
    await pool.query(
      `UPDATE voice_bookings SET status = 'pending', attempts = 0, last_error = NULL, updated_at = now()
        WHERE id = $1 AND status <> 'processing'`,
      [Number(req.params.id) || 0],
    );
    startBot();
    res.redirect(303, '/admin');
  });

  app.post('/admin/bookings/:id/cancel', adminAuth, async (req, res) => {
    await pool.query(
      `UPDATE voice_bookings SET status = 'cancelled', updated_at = now() WHERE id = $1 AND status <> 'processing'`,
      [Number(req.params.id) || 0],
    );
    res.redirect(303, '/admin');
  });

  app.post('/admin/run-worker', adminAuth, (_req, res) => {
    startBot();
    res.redirect(303, '/admin');
  });

  // Errors -> JSON for tools, plain text otherwise
  app.use((err, req, res, _next) => {
    console.error(`[http] ${req.method} ${req.path}:`, err);
    if (req.path.startsWith('/voice/')) {
      return res.status(200).json({ ok: false, message: 'The booking system had a problem. Offer to take a message instead.' });
    }
    res.status(500).send('Server error');
  });

  return app;
}
