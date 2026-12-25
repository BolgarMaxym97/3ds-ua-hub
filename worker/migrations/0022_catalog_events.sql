-- What happened in the catalog, for the feeds (src/feed.ts): a translation appeared ('new') or got
-- another version ('update'). `events` is something else: the app's statistics. The triggers write
-- it, so it is the same however a row changes: a published submission, Game Shelf, SQL by hand.
CREATE TABLE catalog_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  slug      TEXT    NOT NULL REFERENCES translations (slug) ON DELETE CASCADE,
  type      TEXT    NOT NULL CHECK (type IN ('new', 'update')),
  version   TEXT    NOT NULL,
  changelog TEXT,
  at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))  -- when it appeared here
);

CREATE INDEX catalog_events_at ON catalog_events (at);
CREATE INDEX catalog_events_slug ON catalog_events (slug, id);

-- What the catalog had before this table. First the published submissions, each with its own date...
INSERT INTO catalog_events (slug, type, version, changelog, at)
SELECT s.slug, s.kind, json_extract(s.meta_json, '$.version'), json_extract(s.meta_json, '$.changelog'), s.updated_at
FROM submissions s JOIN translations t ON t.slug = s.slug
WHERE s.status = 'published' AND json_extract(s.meta_json, '$.version') IS NOT NULL
ORDER BY s.updated_at;

-- ...then the versions put there by hand, by their release date.
INSERT INTO catalog_events (slug, type, version, changelog, at)
SELECT t.slug, CASE WHEN EXISTS (SELECT 1 FROM catalog_events e WHERE e.slug = t.slug) THEN 'update' ELSE 'new' END,
       t.version, t.changelog, COALESCE(t.released_at || 'T00:00:00Z', t.updated_at)
FROM translations t
WHERE t.published = 1
  AND t.version IS NOT (SELECT e.version FROM catalog_events e WHERE e.slug = t.slug ORDER BY e.id DESC LIMIT 1)
ORDER BY COALESCE(t.released_at || 'T00:00:00Z', t.updated_at);

-- From now on: a published translation whose version is not the one its last event names. The first
-- event is 'new', the rest are updates; hiding it and showing it again at the same version is none.
CREATE TRIGGER catalog_events_insert AFTER INSERT ON translations
WHEN NEW.published = 1
BEGIN
  INSERT INTO catalog_events (slug, type, version, changelog) VALUES (NEW.slug, 'new', NEW.version, NEW.changelog);
END;

CREATE TRIGGER catalog_events_update AFTER UPDATE OF version, published ON translations
WHEN NEW.published = 1
  AND NEW.version IS NOT (SELECT e.version FROM catalog_events e WHERE e.slug = NEW.slug ORDER BY e.id DESC LIMIT 1)
BEGIN
  INSERT INTO catalog_events (slug, type, version, changelog)
  VALUES (NEW.slug, CASE WHEN EXISTS (SELECT 1 FROM catalog_events e WHERE e.slug = NEW.slug) THEN 'update' ELSE 'new' END,
          NEW.version, NEW.changelog);
END;
