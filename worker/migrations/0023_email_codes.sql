-- A submission sent without a browser (mcp/) cannot pass Turnstile: a code from a letter to the
-- author's email stands in for it, and for an update proves the owner too (src/email-code.ts).
-- One code per address at a time, for one submission. The address itself is not kept: its HMAC is.
CREATE TABLE email_codes (
  email_hash TEXT    PRIMARY KEY CHECK (length(email_hash) = 64),
  code_hash  TEXT    NOT NULL CHECK (length(code_hash) = 64),
  attempts   INTEGER NOT NULL DEFAULT 0,
  sent_at    TEXT    NOT NULL,
  expires_at TEXT    NOT NULL
);

-- Letters sent per day (UTC): `key` is 'all', 'email:<hmac>' or 'ip:<hmac>'. Apart from
-- owner_code_sends: these go to any address, and must not use up the owners' codes. The hourly
-- Cron forgets the days gone by.
CREATE TABLE email_code_sends (
  day  TEXT    NOT NULL,
  key  TEXT    NOT NULL,
  sent INTEGER NOT NULL,
  PRIMARY KEY (day, key)
);
