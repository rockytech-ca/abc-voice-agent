-- Call-back requests (live support and other messages) also go in ARI, as a booking request marked
-- "call-back, not an appointment". They're voice_bookings rows with kind = 'callback', linked to
-- their message by message_id. Same as ADDED_COLUMNS in src/db.js.
ALTER TABLE voice_bookings
  ADD COLUMN IF NOT EXISTS kind       TEXT NOT NULL DEFAULT 'appointment',
  ADD COLUMN IF NOT EXISTS message_id BIGINT;
CREATE INDEX IF NOT EXISTS voice_bookings_message_idx ON voice_bookings (message_id) WHERE message_id IS NOT NULL;
