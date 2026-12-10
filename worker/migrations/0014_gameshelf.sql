-- Translations Game Shelf offers the Hub (src/gameshelf.ts). The hourly Cron reads their catalog;
-- each translation we do not have yet becomes an ordinary submission, made by the GitHub Action
-- (scripts/import-gameshelf.ts), checked and moderated like one from the website.

CREATE TABLE gameshelf_items (
  gs_id         INTEGER PRIMARY KEY,            -- the translation's id on Game Shelf
  revision      INTEGER NOT NULL,
  slug          TEXT    NOT NULL,               -- Game Shelf's, for the log; ours comes from the title
  title         TEXT    NOT NULL,
  -- queued: waiting for the Action; submitted: a submission was made (submission_id);
  -- skipped: never imported (in the catalog already, a CIA); failed: the import itself failed (note)
  status        TEXT    NOT NULL CHECK (status IN ('queued', 'submitted', 'skipped', 'failed')),
  note          TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,     -- dispatches so far
  item_json     TEXT,                           -- the catalog item as Game Shelf sent it; cleared once done
  submission_id TEXT,
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX gameshelf_items_status ON gameshelf_items (status, updated_at);

-- The catalog's ETag from the last read: an unchanged catalog costs one 304.
CREATE TABLE gameshelf_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  etag       TEXT,
  checked_at TEXT    NOT NULL
);

-- Where a submission came from: NULL - the website; 'gameshelf' - the import (gs_id).
ALTER TABLE submissions ADD COLUMN source TEXT CHECK (source IS NULL OR source = 'gameshelf');
ALTER TABLE submissions ADD COLUMN gs_id INTEGER;
