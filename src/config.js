import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env if present (Node >= 20.12). Real environment variables win over the file.
const envFile = process.env.ENV_FILE || path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const str = (k, d = '') => (process.env[k] ?? '').trim() || d;
const int = (k, d) => {
  const n = Number.parseInt(str(k), 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (k, d) => {
  const v = str(k).toLowerCase();
  if (!v) return d;
  return ['1', 'true', 'yes', 'on'].includes(v);
};
const list = (k, d = []) => {
  const v = str(k);
  return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : d;
};

// Hours per open day: SHOP_OPEN_TIME-SHOP_CLOSE_TIME, unless SHOP_DAY_HOURS overrides a day,
// e.g. SHOP_DAY_HOURS=6=08:00-17:00 (Saturday closes at 5). 0=Sun ... 6=Sat, comma separated.
const openDays = list('SHOP_OPEN_DAYS', ['1', '2', '3', '4', '5']).map(Number);
const dayHours = Object.fromEntries(openDays.map((d) => [d, { open: str('SHOP_OPEN_TIME', '08:00'), close: str('SHOP_CLOSE_TIME', '17:00') }]));
for (const item of list('SHOP_DAY_HOURS')) {
  const m = /^([0-6])\s*=\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(item);
  if (m) dayHours[+m[1]] = { open: m[2], close: m[3] };
  else console.warn(`[config] SHOP_DAY_HOURS: can't read "${item}" (expected like 6=08:00-17:00)`);
}

const services = list('ARI_SERVICES', ['Other']);
const fallbackService =
  str('ARI_FALLBACK_SERVICE') ||
  [...services].reverse().find((s) => /other/i.test(s)) ||
  services[services.length - 1];

export const config = {
  port: int('PORT', 3000),
  publicBaseUrl: str('PUBLIC_BASE_URL').replace(/\/+$/, ''),
  // NETLIFY_DB_URL is set by Netlify Database (netlify/database/migrations); DATABASE_URL (e.g. Neon) wins if both are set
  databaseUrl: str('DATABASE_URL') || str('NETLIFY_DB_URL'),
  agentToolSecret: str('AGENT_TOOL_SECRET'),
  adminToken: str('ADMIN_TOKEN'),

  elevenlabs: {
    apiBase: str('ELEVENLABS_API_BASE', 'https://api.elevenlabs.io'),
    apiKey: str('ELEVENLABS_API_KEY'),
    voiceId: str('ELEVENLABS_VOICE_ID'),
    // The cheapest model that still handles the booking tools well. ElevenLabs bills old ones as their
    // successor (gemini-2.5-flash ran as the ~5x pricier gemini-3.5-flash), so use a current one.
    llm: str('ELEVENLABS_LLM', 'gemini-3.5-flash-lite'),
    maxCallSeconds: int('ELEVENLABS_MAX_CALL_SECONDS', 300),
    silenceHangupSeconds: int('ELEVENLABS_SILENCE_HANGUP_SECONDS', 30),
    agentId: str('ELEVENLABS_AGENT_ID'),
    bookingToolId: str('ELEVENLABS_BOOKING_TOOL_ID'),
    messageToolId: str('ELEVENLABS_MESSAGE_TOOL_ID'),
    phoneNumberId: str('ELEVENLABS_PHONE_NUMBER_ID'),
  },

  twilio: {
    accountSid: str('TWILIO_ACCOUNT_SID'),
    authToken: str('TWILIO_AUTH_TOKEN'),
    phoneNumber: str('TWILIO_PHONE_NUMBER'),
  },

  shop: {
    name: str('SHOP_NAME', 'ABC Auto'),
    description: str('SHOP_DESCRIPTION', 'an auto repair, body and sales shop'),
    address: str('SHOP_ADDRESS'),
    timezone: str('SHOP_TIMEZONE', 'America/Edmonton'),
    openDays: Object.keys(dayHours).map(Number),
    openTime: str('SHOP_OPEN_TIME', '08:00'),
    closeTime: str('SHOP_CLOSE_TIME', '17:00'),
    dayHours,
    minNoticeHours: int('SHOP_MIN_NOTICE_HOURS', 2),
    maxDaysAhead: int('SHOP_MAX_DAYS_AHEAD', 60),
    extraInfo: str('SHOP_EXTRA_INFO'),
    services,
    fallbackService,
  },

  ari: {
    bookingUrl: str('ARI_BOOKING_URL'),
    iframeSelector: str('ARI_IFRAME_SELECTOR'),
    dryRun: bool('ARI_DRY_RUN', true),
    // Also put call-back requests (live support and other messages) in ARI, in the first open slot,
    // marked "call-back request, not an appointment". They need a phone number and a vehicle make.
    callbacks: bool('ARI_CALLBACKS', true),
    slotFallback: str('ARI_SLOT_FALLBACK', 'nearest'),
    maxShiftMinutes: int('ARI_MAX_SHIFT_MINUTES', 120),
    phoneFormat: str('ARI_PHONE_FORMAT', 'digits'),
    flowFile: path.resolve(ROOT, str('ARI_FLOW_FILE', 'ari-flow.json')),
    stepTimeoutMs: int('ARI_STEP_TIMEOUT_MS', 15000),
  },

  worker: {
    enabled: bool('WORKER_ENABLED', true),
    intervalMinutes: Math.max(1, int('WORKER_INTERVAL_MINUTES', 5)),
    processImmediately: bool('PROCESS_IMMEDIATELY', true),
    maxAttempts: Math.max(1, int('MAX_ATTEMPTS', 3)),
    batchSize: Math.max(1, int('WORKER_BATCH_SIZE', 5)),
    // Netlify: a booking that fails is tried again this long after, in the same bot run (0 = leave it
    // for the next run). There's no 5-minute sweep there: it kept the database awake all day.
    retryDelaySeconds: Math.max(0, int('WORKER_RETRY_DELAY_SECONDS', 60)),
  },

  browser: {
    wsEndpoint: str('BROWSER_WS_ENDPOINT'),
    chromiumPath: str('CHROMIUM_PATH'),
    headful: bool('HEADFUL', false),
  },

  alerts: {
    webhookUrl: str('ALERT_WEBHOOK_URL'),
    smsTo: str('ALERT_SMS_TO'),
  },
};

/** Throws a readable error listing which env vars are missing. */
export function requireEnv(names) {
  const missing = names.filter((n) => !str(n));
  if (missing.length) {
    throw new Error(`Missing in .env: ${missing.join(', ')}`);
  }
}
