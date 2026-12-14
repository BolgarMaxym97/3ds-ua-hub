-- Who may send an update: the owner's email (lowercase), set when the moderator publishes their
-- first submission, kept while the translation is in the catalog. The owner proves it with a code
-- sent there (src/owner.ts). owner_token_hash stays only for translations published before this: an
-- update sent with that token moves them over to the email, and the token stops working.
ALTER TABLE translations ADD COLUMN owner_email TEXT;

-- One code per translation at a time, for its owner's email. Sent: 15 minutes to type it in;
-- confirmed (verified_at): 3 hours to send the update. The hourly Cron removes the stale ones.
CREATE TABLE owner_codes (
  slug        TEXT    PRIMARY KEY REFERENCES translations (slug) ON DELETE CASCADE,
  code_hash   TEXT    NOT NULL CHECK (length(code_hash) = 64),
  attempts    INTEGER NOT NULL DEFAULT 0,
  sent_at     TEXT    NOT NULL,
  expires_at  TEXT    NOT NULL,
  verified_at TEXT
);

-- Codes sent per translation per day (UTC): caps the letters, so nobody spends Brevo's free daily
-- allowance on someone's inbox. The hourly Cron forgets the days gone by.
CREATE TABLE owner_code_sends (
  day  TEXT    NOT NULL,
  slug TEXT    NOT NULL,
  sent INTEGER NOT NULL,
  PRIMARY KEY (day, slug)
);
