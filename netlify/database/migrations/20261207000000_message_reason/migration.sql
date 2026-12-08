-- Phone messages get a reason (live_support = the caller wants a real person; also quote, complaint,
-- tow, question, other) and a "done" time that staff set on /admin.
-- Same as MESSAGE_COLUMNS in src/db.js, which adds them itself when not on Netlify Database.
ALTER TABLE voice_messages
  ADD COLUMN IF NOT EXISTS reason     TEXT,
  ADD COLUMN IF NOT EXISTS handled_at TIMESTAMPTZ;
