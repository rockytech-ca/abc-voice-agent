import crypto from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { pool } from './db.js';
import {
  callbackNotes, formatDateLong, formatTime12, MESSAGE_REASONS, normalizePhone, nowInZone, validateBooking, vehicleFrom,
} from './booking.js';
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

// While the bot is working on a booking, /admin refreshes itself. A booking untouched for longer
// than this is waiting for a later run, so the page stops (each refresh wakes the database).
const BOT_WORKING_MS = 15 * 60_000;

/**
 * triggerWorker: starts the ARI bot without waiting for it. Default = in this process (local, Docker/Render).
 *   Netlify passes one that calls the background function instead.
 * ready: optional async check run before anything touches the database (Netlify: make sure the tables exist).
 * botSchedule: when the bot runs, as shown on /admin.
 */
export function createApp({ triggerWorker = runBotInProcess, ready, botSchedule } = {}) {
  botSchedule ??= `Bot runs every ${config.worker.intervalMinutes} min${config.worker.processImmediately ? ' and right after each call' : ''}`;
  const startBot = () => {
    const failed = (e) => console.error('[worker] could not start the bot:', e);
    try {
      Promise.resolve(triggerWorker()).catch(failed);
    } catch (e) {
      failed(e);
    }
  };
  // Put after the login check on each route, so /health, bots and scanners never touch the
  // database (on Netlify any query wakes it for at least 5 billed minutes).
  const db = async (_req, _res, next) => {
    if (ready) await ready();
    next();
  };
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  // ── Tool: create_booking (called by the ElevenLabs agent mid-call) ──
  app.post('/voice/tools/create-booking', agentAuth, db, async (req, res) => {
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

  // ── Tool: take_message (live support / wants a person, and anything else that isn't a booking) ──
  // Listed on /admin with the bookings and texted to the owner. With ARI_CALLBACKS the bot also puts it
  // in ARI, in the first open slot, as a request marked "call-back request, not an appointment".
  app.post('/voice/tools/take-message', agentAuth, db, async (req, res) => {
    const b = req.body ?? {};
    const message = String(b.message ?? '').trim().slice(0, 2000);
    if (!message) return res.json({ ok: false, message: 'What message should I pass on?' });
    const phone = normalizePhone(b.callback_phone) ?? normalizePhone(b.caller_id);
    const name = String(b.caller_name ?? '').trim().slice(0, 100) || null;
    const urgent = b.urgent === true || b.urgent === 'true';
    const reason = Object.hasOwn(MESSAGE_REASONS, b.reason) ? b.reason : 'other';
    const conversationId = String(b.conversation_id ?? '').trim().slice(0, 100) || null;
    const liveSupport = reason === 'live_support';
    const reply = {
      ok: true,
      message: liveSupport
        ? 'Saved. Tell the caller a person from the shop will call them back as soon as they can.'
        : 'Message saved. Tell the caller someone from the shop will call them back.',
    };

    // The agent may send the same message twice in one call (a retry): save, text and enter it once
    if (conversationId) {
      const dup = await pool.query('SELECT 1 FROM voice_messages WHERE conversation_id = $1 AND message = $2', [conversationId, message]);
      if (dup.rows.length) return res.json(reply);
    }
    const { rows } = await pool.query(
      `INSERT INTO voice_messages (caller_name, phone, message, urgent, reason, caller_id, conversation_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [name, phone?.e164 ?? null, message, urgent, reason, b.caller_id || null, conversationId],
    );
    const id = rows[0].id;

    // ARI needs a phone number and a vehicle make; without them it stays on /admin and in the text only
    const vehicle = vehicleFrom(b);
    if (config.ari.callbacks && phone && vehicle.vehicle_make) {
      const local = nowInZone(config.shop.timezone);
      await pool.query(
        `INSERT INTO voice_bookings (kind, message_id, customer_name, phone, vehicle_year, vehicle_make, vehicle_model,
                                     service, preferred_date, preferred_time, notes, caller_id, conversation_id, payload_hash)
         VALUES ('callback', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          id, name ?? 'Phone caller', phone.e164, vehicle.vehicle_year, vehicle.vehicle_make, vehicle.vehicle_model,
          config.shop.fallbackService, local.date, new Date(local.localMs).toISOString().slice(11, 16),
          callbackNotes({ reason, message, urgent }), b.caller_id || null, conversationId, `callback:${id}`,
        ],
      );
      if (config.worker.processImmediately) startBot();
    }

    const who = `${name ?? 'caller'} (${phone?.e164 ?? 'no number'})`;
    const sent = await sendAlert(
      `${urgent ? 'URGENT ' : ''}` +
        (liveSupport
          ? `LIVE SUPPORT: ${who} wants to talk to someone at ${config.shop.name}, please call back. ${message}`
          : `Phone message for ${config.shop.name}${reason === 'other' ? '' : ` (${MESSAGE_REASONS[reason].toLowerCase()})`} from ${who}: ${message}`),
      { type: 'voice_message', id, reason },
    );
    if (sent) await pool.query('UPDATE voice_messages SET alerted = true WHERE id = $1', [id]);
    console.log(`[tool] message ${id} (${reason}${urgent ? ', urgent' : ''}): ${who}`);
    res.json(reply);
  });

  // ── Admin page: bookings and call-back requests in one list (the bot puts both in ARI) ──
  app.get('/admin', adminAuth, db, async (_req, res) => {
    const bookings = (await pool.query(
      `SELECT id, reference, kind, status, customer_name, phone, email, vehicle_year, vehicle_make, vehicle_model,
              service, to_char(preferred_date, 'YYYY-MM-DD') AS preferred_date, preferred_time, notes,
              booked_slot, attempts, last_error, screenshot IS NOT NULL AS has_shot, created_at, updated_at
         FROM voice_bookings ORDER BY created_at DESC LIMIT 100`,
    )).rows;
    // Each message with its ARI copy (kind 'callback'), if it has one
    const messages = (await pool.query(
      `SELECT m.*, b.id AS ari_id, b.reference AS ari_ref, b.status AS ari_status, b.booked_slot AS ari_slot,
              b.attempts AS ari_attempts, b.last_error AS ari_error, b.screenshot IS NOT NULL AS ari_shot
         FROM voice_messages m LEFT JOIN voice_bookings b ON b.message_id = m.id
        ORDER BY m.created_at DESC LIMIT 100`,
    )).rows;
    const fmt = (d) => new Date(d).toLocaleString('en-CA', { timeZone: config.shop.timezone, dateStyle: 'medium', timeStyle: 'short' });
    const badge = { pending: '#8a6d00', processing: '#1f5fbf', submitted: '#1d7a3a', dry_run: '#5b4bb7', needs_review: '#b3261e', cancelled: '#666' };
    const botWorking = bookings.some(
      (b) => ['pending', 'processing'].includes(b.status) && Date.now() - new Date(b.updated_at).getTime() < BOT_WORKING_MS,
    );

    const bookingRow = (b) => `<tr>
 <td>${esc(b.reference)}</td><td>${esc(fmt(b.created_at))}</td>
 <td>${esc(b.customer_name)}<br>${esc(b.phone)}${b.email ? `<br>${esc(b.email)}` : ''}</td>
 <td>${esc([b.vehicle_year, b.vehicle_make, b.vehicle_model].filter(Boolean).join(' '))}<br><b>${esc(b.service)}</b>${b.notes ? `<br><small>${esc(b.notes)}</small>` : ''}</td>
 <td>${esc(formatDateLong(b.preferred_date))}<br>${esc(formatTime12(b.preferred_time))}${b.booked_slot ? `<br><small>ARI slot: ${esc(b.booked_slot)}</small>` : ''}</td>
 <td><span class="b" style="background:${badge[b.status] ?? '#666'}">${esc(b.status.replace('_', ' '))}</span><br><small>tries: ${b.attempts}</small>
   ${b.last_error ? `<div class="err">${esc(b.last_error)}</div>` : ''}</td>
 <td>${b.has_shot ? `<a href="/admin/bookings/${b.id}/screenshot" target="_blank">screenshot</a><br>` : ''}
   ${['needs_review', 'dry_run', 'pending'].includes(b.status) ? `<form method="post" action="/admin/bookings/${b.id}/retry"><button>Retry</button></form>` : ''}
   ${b.status !== 'submitted' && b.status !== 'cancelled' ? `<form method="post" action="/admin/bookings/${b.id}/cancel"><button>Cancel</button></form>` : ''}</td>
</tr>`;
    // A call-back request: not an appointment. Staff call back, then press Done. Its ARI copy (a request
    // marked "call-back, not an appointment") is shown here, not as a booking row of its own.
    const messageRow = (m) => {
      const label = MESSAGE_REASONS[m.reason] ?? MESSAGE_REASONS.other;
      const ari = m.ari_id
        ? `<br><small>ARI ${esc(m.ari_ref)}:</small> <span class="b" style="background:${badge[m.ari_status] ?? '#666'}">${esc(m.ari_status.replace('_', ' '))}</span>
   ${m.ari_slot ? `<br><small>ARI slot: ${esc(m.ari_slot)}</small>` : ''}<br><small>tries: ${m.ari_attempts}</small>
   ${m.ari_error ? `<div class="err">${esc(m.ari_error)}</div>` : ''}`
        : `<br><small>not in ARI (${config.ari.callbacks ? 'needs a phone number and a vehicle' : 'ARI_CALLBACKS is off'})</small>`;
      return `<tr class="${m.handled_at ? 'done' : 'msg'}">
 <td>MSG-${m.id}</td><td>${esc(fmt(m.created_at))}</td>
 <td>${esc(m.caller_name ?? '')}<br>${esc(m.phone ?? '')}</td>
 <td><b>${esc(label)}</b><br>${esc(m.message)}</td>
 <td>Call back${m.urgent ? '<br><b class="urgent">URGENT</b>' : ''}</td>
 <td><span class="b" style="background:${m.handled_at ? '#666' : m.reason === 'live_support' ? '#c25e00' : '#8a6d00'}">${m.handled_at ? 'done' : 'to call back'}</span>
   ${m.handled_at ? `<br><small>${esc(fmt(m.handled_at))}</small>` : ''}${ari}</td>
 <td><form method="post" action="/admin/messages/${m.id}/${m.handled_at ? 'reopen' : 'done'}"><button>${m.handled_at ? 'Undo' : 'Done'}</button></form>
   ${m.ari_shot ? `<br><a href="/admin/bookings/${m.ari_id}/screenshot" target="_blank">screenshot</a>` : ''}
   ${['needs_review', 'dry_run', 'pending'].includes(m.ari_status) ? `<br><form method="post" action="/admin/bookings/${m.ari_id}/retry"><button>Retry ARI</button></form>` : ''}</td>
</tr>`;
    };
    const rows = [
      ...bookings.filter((b) => b.kind !== 'callback').map((b) => ({ at: new Date(b.created_at), html: bookingRow(b) })),
      ...messages.map((m) => ({ at: new Date(m.created_at), html: messageRow(m) })),
    ].sort((a, b) => b.at - a.at);

    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(config.shop.name)} · phone bookings</title>
<style>
 body{font:14px/1.4 system-ui,sans-serif;margin:24px;color:#1b1b1b;background:#fafafa}
 h1{font-size:20px;margin:0 0 4px} .sub{color:#666;margin-bottom:20px}
 table{border-collapse:collapse;width:100%;background:#fff;margin-bottom:28px}
 th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #eee;vertical-align:top}
 th{font-size:12px;text-transform:uppercase;color:#666;letter-spacing:.03em}
 .b{color:#fff;border-radius:10px;padding:2px 8px;font-size:12px;white-space:nowrap}
 .err{color:#b3261e;font-size:12px;max-width:340px} button{cursor:pointer}
 form{display:inline} tr.msg{background:#fff8ef} tr.done{color:#888} .urgent{color:#b3261e} td:first-child{white-space:nowrap}
</style></head><body>
<h1>${esc(config.shop.name)} · AI phone bookings and call-backs</h1>
<div class="sub">${esc(botSchedule)} ·
ARI dry run: <b>${config.ari.dryRun ? 'ON (fills the form, does not submit)' : 'off'}</b> ·
${botWorking ? 'page refreshes every 15 s while the bot works' : '<a href="/admin">Refresh</a>'}
<form method="post" action="/admin/run-worker"><button>Run bot now</button></form></div>
<table><tr><th>Ref</th><th>Received</th><th>Customer</th><th>Vehicle / service or message</th><th>Asked for</th><th>Status</th><th></th></tr>
${rows.map((r) => r.html).join('') || '<tr><td colspan="7">No phone bookings or call-backs yet.</td></tr>'}
</table>
${botWorking ? `<script>
// Refreshes only while the bot works, and only while the tab is showing: each load wakes the database
setTimeout(function reload() {
  if (document.visibilityState === 'visible') location.reload();
  else document.addEventListener('visibilitychange', reload, { once: true });
}, 15000);
</script>` : ''}</body></html>`);
  });

  app.post('/admin/messages/:id/done', adminAuth, db, async (req, res) => {
    await pool.query('UPDATE voice_messages SET handled_at = now() WHERE id = $1 AND handled_at IS NULL', [Number(req.params.id) || 0]);
    res.redirect(303, '/admin');
  });

  app.post('/admin/messages/:id/reopen', adminAuth, db, async (req, res) => {
    await pool.query('UPDATE voice_messages SET handled_at = NULL WHERE id = $1', [Number(req.params.id) || 0]);
    res.redirect(303, '/admin');
  });

  app.get('/admin/bookings/:id/screenshot', adminAuth, db, async (req, res) => {
    const { rows } = await pool.query('SELECT screenshot FROM voice_bookings WHERE id = $1', [Number(req.params.id) || 0]);
    if (!rows[0]?.screenshot) return res.status(404).send('No screenshot');
    res.type('image/jpeg').send(rows[0].screenshot);
  });

  app.post('/admin/bookings/:id/retry', adminAuth, db, async (req, res) => {
    await pool.query(
      `UPDATE voice_bookings SET status = 'pending', attempts = 0, last_error = NULL, updated_at = now()
        WHERE id = $1 AND status <> 'processing'`,
      [Number(req.params.id) || 0],
    );
    startBot();
    res.redirect(303, '/admin');
  });

  app.post('/admin/bookings/:id/cancel', adminAuth, db, async (req, res) => {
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
