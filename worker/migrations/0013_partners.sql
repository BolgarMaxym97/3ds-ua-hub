-- Other websites that take the catalog and the files through /v1/partner/* (src/partner.ts).
-- A row is added by hand from what scripts/partner-token.mjs prints; only the token's sha256 is kept.
CREATE TABLE partners (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  daily_downloads INTEGER NOT NULL DEFAULT 300 CHECK (daily_downloads >= 0), -- files a UTC day
  daily_catalog INTEGER NOT NULL DEFAULT 100 CHECK (daily_catalog >= 0),     -- catalog requests a UTC day
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- Requests counted per partner and UTC day. partner_id 0 is every partner together, held against
-- PARTNER_DAILY_DOWNLOADS. The hourly Cron drops days older than 90.
CREATE TABLE partner_usage (
  partner_id INTEGER NOT NULL,
  day TEXT NOT NULL, -- YYYY-MM-DD, UTC
  catalog INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (partner_id, day)
);
