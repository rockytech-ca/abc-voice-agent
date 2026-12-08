import crypto from 'node:crypto';
import { config } from './config.js';

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// ── time helpers (all "local" values are shop-local wall-clock time) ──

/** Current wall-clock time in a timezone, as { date: 'YYYY-MM-DD', localMs } */
export function nowInZone(timeZone, at = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at).map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const localMs = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return { date, localMs };
}

export function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Accepts "14:30", "2:30 pm", "2pm", "09:00", "9" -> "HH:MM" (24h) or null */
export function parseTime(s) {
  const t = String(s ?? '').trim().toLowerCase().replace(/\./g, '');
  const m = /^(\d{1,2})(?::?(\d{2}))?\s*(am|pm|a|p)?$/.exec(t);
  if (!m) return null;
  let h = +m[1];
  const min = m[2] ? +m[2] : 0;
  const ap = m[3]?.[0];
  if (min > 59) return null;
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === 'p' && h !== 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
  }
  if (h > 23) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export function weekday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function formatTime12(hhmm) {
  let [h, m] = hhmm.split(':').map(Number);
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${String(m).padStart(2, '0')} ${ap}`;
}

export function formatDateLong(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return `${DAY_NAMES[weekday(dateStr)]}, ${MONTH_NAMES[m - 1]} ${d}, ${y}`;
}

/** Opening hours for a weekday (0=Sun): { open, close } as HH:MM. */
export function hoursFor(shop, dow) {
  return shop.dayHours?.[dow] ?? { open: shop.openTime, close: shop.closeTime };
}

/** "Monday to Friday, 8:00 AM to 6:00 PM; Saturday, 8:00 AM to 5:00 PM" */
export function hoursText(shop = config.shop) {
  const days = [...shop.openDays].sort((a, b) => a - b);
  if (!days.length) return 'by appointment';
  // Days with the same hours, in groups (first group is open-close of the first day, etc.)
  const groups = [];
  for (const d of days) {
    const h = hoursFor(shop, d);
    const key = `${h.open}-${h.close}`;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, h, days: [] }));
    g.days.push(d);
  }
  return groups
    .map(({ h, days: ds }) => {
      const contiguous = ds.every((d, i) => i === 0 || d === ds[i - 1] + 1);
      const dayText = contiguous && ds.length > 2
        ? `${DAY_NAMES[ds[0]]} to ${DAY_NAMES[ds[ds.length - 1]]}`
        : ds.map((d) => DAY_NAMES[d]).join(', ');
      return `${dayText}, ${formatTime12(h.open)} to ${formatTime12(h.close)}`;
    })
    .join('; ');
}

// ── phone ──

export function normalizePhone(s) {
  let d = String(s ?? '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length !== 10) return null;
  return { digits: d, e164: `+1${d}` };
}

export function formatPhone(digits, style = config.ari.phoneFormat) {
  if (style === 'e164') return `+1${digits}`;
  if (style === 'dashes') return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  return digits;
}

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * take_message "reason" values (what the agent may send) -> the label staff see on /admin and in the text.
 * live_support = the caller asked for a real person (manager, owner, someone at the shop).
 */
export const MESSAGE_REASONS = {
  live_support: 'Live support',
  quote: 'Quote',
  complaint: 'Complaint',
  tow: 'Tow / breakdown',
  question: 'Question',
  other: 'Message',
};

// ── validation of what the voice agent sends ──

/** vehicle_year / vehicle_make / vehicle_model from a tool call, cleaned. Make is '' when not given. */
export function vehicleFrom(body) {
  const vehicle_make = clean(body.vehicle_make, 50);
  const vehicle_model = clean(body.vehicle_model, 50) || null;
  let vehicle_year = Number.parseInt(body.vehicle_year, 10);
  const maxYear = new Date().getFullYear() + 2;
  if (!Number.isFinite(vehicle_year) || vehicle_year < 1950 || vehicle_year > maxYear) vehicle_year = null;
  return { vehicle_year, vehicle_make, vehicle_model };
}

/** What a call-back request says about itself in ARI (after "CALL-BACK REQUEST, NOT AN APPOINTMENT"). */
export function callbackNotes({ reason, message, urgent }) {
  const label = MESSAGE_REASONS[reason] ?? MESSAGE_REASONS.other;
  return `${urgent ? 'URGENT. ' : ''}${label}: ${clean(message, 1000)}`;
}

/**
 * Days a call-back request can go in ARI: today first, then the next open days (shop-local),
 * so it lands on the calendar as soon as possible. The bot takes the first one ARI has a free slot on.
 */
export function callbackDates({ shop = config.shop, now = new Date(), count = 10 } = {}) {
  const [y, m, d] = nowInZone(shop.timezone, now).date.split('-').map(Number);
  const dates = [];
  for (let i = 0; dates.length < count && i < 31; i++) {
    const date = new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10);
    if (shop.openDays.includes(weekday(date))) dates.push(date);
  }
  return dates;
}

/**
 * Validates the create_booking tool payload.
 * Returns { errors: string[], value } — errors are written so the voice agent can read them to the caller.
 */
export function validateBooking(body, { shop = config.shop, now = new Date() } = {}) {
  const errors = [];
  const notes = [];

  const customer_name = clean(body.customer_name, 100);
  if (customer_name.length < 2) errors.push("I still need the caller's name.");

  const phone = normalizePhone(body.callback_phone) || normalizePhone(body.caller_id);
  if (!phone) errors.push('I need a 10-digit callback phone number.');

  const { vehicle_year, vehicle_make, vehicle_model } = vehicleFrom(body);
  if (!vehicle_make) errors.push('I need the vehicle make (for example Ford or Toyota).');

  let email = clean(body.email, 120).toLowerCase() || null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    notes.push(`Caller gave email as "${email}" (could not verify).`);
    email = null;
  }

  const requestedService = clean(body.service, 80);
  let service = shop.services.find((s) => s.toLowerCase() === requestedService.toLowerCase());
  if (!service) {
    service = shop.fallbackService;
    if (requestedService) notes.push(`Caller asked for: ${requestedService}.`);
  }

  const issue = clean(body.issue_description, 1000);

  const date = parseDate(body.preferred_date);
  const time = parseTime(body.preferred_time);
  if (!date) errors.push('I need the preferred date as YYYY-MM-DD.');
  if (!time) errors.push('I need the preferred time as HH:MM in 24-hour time.');

  if (date && time) {
    const hours = hoursText(shop);
    const local = nowInZone(shop.timezone, now);
    const [y, m, d] = date.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    const requestedMs = Date.UTC(y, m - 1, d, hh, mm);
    const dow = weekday(date);

    if (!shop.openDays.includes(dow)) {
      errors.push(`The shop is closed on ${DAY_NAMES[dow]}s. Open hours: ${hours}. Ask for another day.`);
    } else if (toMinutes(time) < toMinutes(hoursFor(shop, dow).open) || toMinutes(time) >= toMinutes(hoursFor(shop, dow).close)) {
      errors.push(`${formatTime12(time)} is outside shop hours (${hours}). Ask for a time inside those hours.`);
    }
    if (requestedMs < local.localMs + shop.minNoticeHours * 3_600_000) {
      errors.push(
        shop.minNoticeHours > 0
          ? `That time is too soon. Appointments need at least ${shop.minNoticeHours} hours notice. Today is ${formatDateLong(local.date)}.`
          : `That time has already passed. Today is ${formatDateLong(local.date)}.`,
      );
    }
    if (requestedMs > local.localMs + shop.maxDaysAhead * 86_400_000) {
      errors.push(`That is too far ahead. Bookings can be made up to ${shop.maxDaysAhead} days out.`);
    }
  }

  const value = {
    customer_name,
    phone: phone?.e164 ?? null,
    email,
    vehicle_year,
    vehicle_make,
    vehicle_model,
    service,
    preferred_date: date,
    preferred_time: time,
    notes: [issue, ...notes].filter(Boolean).join(' ') || null,
    caller_id: clean(body.caller_id, 30) || null,
    conversation_id: clean(body.conversation_id, 100) || null,
  };
  value.payload_hash = crypto
    .createHash('sha256')
    .update(JSON.stringify([
      value.customer_name.toLowerCase(), value.phone, value.vehicle_make.toLowerCase(),
      value.vehicle_model?.toLowerCase(), value.service, value.preferred_date, value.preferred_time,
    ]))
    .digest('hex');

  return { errors, value };
}

/** The date values the flow file can use, for one day (YYYY-MM-DD). */
export function ariDateFields(date) {
  return {
    date,
    // Month counted from 0, no zero padding ("2026-11-8" = Dec 8): what PrimeNG/Angular calendars (ARI) put in data-date
    date_js: `${+date.slice(0, 4)}-${+date.slice(5, 7) - 1}-${+date.slice(8, 10)}`,
    date_long: formatDateLong(date),
  };
}

/** Everything the ARI bot's flow file can use as {{booking.xxx}} */
export function buildAriContext(row) {
  const date = row.preferred_date instanceof Date
    ? row.preferred_date.toISOString().slice(0, 10)
    : String(row.preferred_date).slice(0, 10);
  const phone = normalizePhone(row.phone);
  const [first_name, ...rest] = row.customer_name.trim().split(/\s+/);
  const vehicle = [row.vehicle_year, row.vehicle_make, row.vehicle_model].filter(Boolean).join(' ');
  const time12 = formatTime12(row.preferred_time);
  const dateLong = formatDateLong(date);
  const isCallback = row.kind === 'callback';
  const ariNotes = isCallback
    ? [
      `CALL-BACK REQUEST, NOT AN APPOINTMENT. Please call ${row.customer_name} at ${phone ? formatPhone(phone.digits, 'dashes') : row.phone}.`,
      (row.notes ?? '').replace(/([^.!?\s])\s*$/, '$1.'),
      vehicle ? `Vehicle: ${vehicle}.` : '',
      `Taken by the AI phone receptionist, ref ${row.reference}.`,
    ]
    : [
      `Booked by phone (AI receptionist), ref ${row.reference}.`,
      row.notes ? `Issue: ${row.notes}` : '',
      vehicle ? `Vehicle: ${vehicle}.` : '',
      `Caller asked for ${dateLong} at ${time12}.`,
    ];
  return {
    is_callback: isCallback,
    reference: row.reference,
    customer_name: row.customer_name,
    first_name,
    last_name: rest.join(' ') || first_name,
    phone_formatted: phone ? formatPhone(phone.digits) : row.phone,
    phone_e164: phone?.e164 ?? row.phone,
    email: row.email ?? '',
    vehicle_year: row.vehicle_year ?? '',
    vehicle_make: row.vehicle_make,
    vehicle_model: row.vehicle_model ?? '',
    vehicle,
    service: row.service,
    ...ariDateFields(date),
    time: row.preferred_time,
    time_12h: time12,
    notes: row.notes ?? '',
    ari_notes: ariNotes.filter(Boolean).join(' '),
  };
}
