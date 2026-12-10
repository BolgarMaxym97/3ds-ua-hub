-- Translations people upload through the website (src/submissions.ts). A submission lives in R2
-- under incoming/<id>/ until the moderator publishes or rejects it; the catalog never reads it.

CREATE TABLE submissions (
  id             TEXT    PRIMARY KEY CHECK (length(id) = 16 AND id NOT GLOB '*[^0-9a-f]*'),
  kind           TEXT    NOT NULL CHECK (kind IN ('new', 'update')),
  slug           TEXT    NOT NULL,
  -- reserved: waiting for the files; validating: files in, the GitHub Action checks them;
  -- review: waiting for the moderator; then published, rejected, failed (a check said no or never
  -- answered) or expired (the files never came).
  status         TEXT    NOT NULL CHECK (status IN ('reserved', 'validating', 'review', 'published', 'rejected', 'failed', 'expired')),
  meta_json      TEXT    NOT NULL,               -- title, version, authors, ... as the form sent them, cleaned
  variants_json  TEXT    NOT NULL,               -- [{"tid": "...", "region": "EUR"}]
  patch_size     INTEGER NOT NULL CHECK (patch_size > 0),
  patch_sha256   TEXT    NOT NULL CHECK (length(patch_sha256) = 64),
  icon_size      INTEGER NOT NULL CHECK (icon_size > 0),
  icon_sha256    TEXT    NOT NULL CHECK (length(icon_sha256) = 64),
  banner_size    INTEGER NOT NULL CHECK (banner_size > 0),
  banner_sha256  TEXT    NOT NULL CHECK (length(banner_sha256) = 64),
  report_json    TEXT,                           -- what the checks found
  reject_reason  TEXT,                           -- shown to the author
  token_hash     TEXT    NOT NULL,               -- sha256 of the token only the author has
  email          TEXT,                           -- for the status letters; cleared once decided
  ip_hash        TEXT    NOT NULL,               -- HMAC of the IP with a key that changes daily: counts uploads per day, names nobody
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  expires_at     TEXT                            -- reserved / validating: when the Cron gives up on it
);

CREATE INDEX submissions_status ON submissions (status, expires_at);
CREATE INDEX submissions_ip ON submissions (ip_hash, created_at);
CREATE INDEX submissions_slug ON submissions (slug, status);

-- Who may send an update: the hash of the token the first submission got. NULL: added by hand.
ALTER TABLE translations ADD COLUMN owner_token_hash TEXT;

-- What R2 holds outside incoming/, measured by the hourly Cron (src/quota.ts).
CREATE TABLE storage_usage (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  bytes       INTEGER NOT NULL,
  measured_at TEXT    NOT NULL
);
