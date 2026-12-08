import pg from 'pg';
import { config } from './config.js';

function createPool() {
  const p = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 5,
    idleTimeoutMillis: 30_000,
  });
  p.on('error', (err) => console.error('[db] idle client error:', err.message));
  return p;
}

// `let` on purpose: importers see the new pool after closePool() (ES module live binding).
export let pool = createPool();

/**
 * Serverless (Netlify): call at the end of each invocation. The instance is frozen between
 * requests and an open connection can die meanwhile; the next query then fails. Closing here
 * means every invocation starts with a fresh connection (cheap with Neon's pooled URL).
 */
export async function closePool() {
  const old = pool;
  pool = createPool();
  await old.end().catch((err) => console.error('[db] close:', err.message));
}

/** Bookings left "processing" longer than this were abandoned (crash, restart, function timeout). */
export const STALE_LOCK_SQL = "status = 'processing' AND locked_at < now() - interval '15 minutes'";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS voice_bookings (
  id               BIGSERIAL PRIMARY KEY,
  reference        TEXT GENERATED ALWAYS AS ('ABC-' || id::text) STORED,
  -- pending -> processing -> submitted | dry_run | needs_review | cancelled
  status           TEXT NOT NULL DEFAULT 'pending',
  customer_name    TEXT NOT NULL,
  phone            TEXT NOT NULL,
  email            TEXT,
  vehicle_year     INT,
  vehicle_make     TEXT NOT NULL,
  vehicle_model    TEXT,
  service          TEXT NOT NULL,
  preferred_date   DATE NOT NULL,
  preferred_time   TEXT NOT NULL,
  notes            TEXT,
  caller_id        TEXT,
  conversation_id  TEXT,
  payload_hash     TEXT NOT NULL,
  booked_slot      TEXT,
  attempts         INT NOT NULL DEFAULT 0,
  last_error       TEXT,
  screenshot       BYTEA,
  locked_at        TIMESTAMPTZ,
  submitted_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS voice_bookings_dedupe
  ON voice_bookings (conversation_id, payload_hash) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS voice_bookings_status_idx ON voice_bookings (status, created_at);

CREATE TABLE IF NOT EXISTS voice_messages (
  id               BIGSERIAL PRIMARY KEY,
  caller_name      TEXT,
  phone            TEXT,
  message          TEXT NOT NULL,
  urgent           BOOLEAN NOT NULL DEFAULT false,
  caller_id        TEXT,
  conversation_id  TEXT,
  alerted          BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

// Added 2026-12-07 (same as the later migrations in netlify/database/migrations):
// - messages: why the caller wants a call back (MESSAGE_REASONS in booking.js; live_support = wants
//   a person) and when staff marked it done on /admin.
// - bookings: kind 'callback' = a message the bot also puts in ARI as a request marked
//   "call-back, not an appointment", linked to its message by message_id.
const ADDED_COLUMNS = `
ALTER TABLE voice_messages
  ADD COLUMN IF NOT EXISTS reason     TEXT,
  ADD COLUMN IF NOT EXISTS handled_at TIMESTAMPTZ;
ALTER TABLE voice_bookings
  ADD COLUMN IF NOT EXISTS kind       TEXT NOT NULL DEFAULT 'appointment',
  ADD COLUMN IF NOT EXISTS message_id BIGINT;
CREATE INDEX IF NOT EXISTS voice_bookings_message_idx ON voice_bookings (message_id) WHERE message_id IS NOT NULL;
`;

/**
 * Creates the tables and columns that are missing. On Netlify Database they come from the
 * migrations in netlify/database/migrations (applied at deploy), so nothing is run there.
 */
export async function migrate() {
  const { rows } = await pool.query(
    `SELECT to_regclass('voice_bookings') IS NOT NULL AND to_regclass('voice_messages') IS NOT NULL AS ready,
            EXISTS (SELECT 1 FROM pg_attribute
                     WHERE attrelid = to_regclass('voice_messages') AND attname = 'handled_at' AND NOT attisdropped)
        AND EXISTS (SELECT 1 FROM pg_attribute
                     WHERE attrelid = to_regclass('voice_bookings') AND attname = 'message_id' AND NOT attisdropped) AS has_columns`,
  );
  if (!rows[0].ready) await pool.query(SCHEMA);
  if (!rows[0].has_columns) await pool.query(ADDED_COLUMNS);
}
