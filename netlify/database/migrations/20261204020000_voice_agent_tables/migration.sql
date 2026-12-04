-- Tables for the AI phone receptionist: booking requests (queue for the ARI bot) and messages.
-- Same as SCHEMA in src/db.js, which creates them itself when not on Netlify Database.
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
