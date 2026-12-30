-- The app's own releases, for its self-update: the newest published one is the catalog's `hub`
-- block (src/catalog.ts). Its CIA sits in R2 at file_key, served like any other file at /v1/f/.
-- tools/hub_release.py writes the row as a draft; events get "hub_update" from each console that updated.
CREATE TABLE hub_releases (
  version     TEXT    PRIMARY KEY CHECK (version GLOB '[0-9]*.[0-9]*.[0-9]*' AND version NOT GLOB '*[^0-9.]*'),
  notes       TEXT    NOT NULL,  -- "Що нового", a line per point
  file_key    TEXT    NOT NULL CHECK (file_key = '3ds-ua-hub/cia/' || version || '/hub.cia'),
  file_size   INTEGER NOT NULL CHECK (file_size > 0),
  file_sha256 TEXT    NOT NULL CHECK (length(file_sha256) = 64 AND file_sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  published   INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1))
);
