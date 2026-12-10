-- A CIA an author keeps on their own server (homebrew sent through the website as a link): the
-- catalog names it by the usual key <slug>/cia/<version>/all.cia, and GET /v1/f/<key> streams it
-- from file_url (src/files.ts) instead of R2. The app sees no difference and checks the sha256.
-- link_broken_at: the daily check (src/links.ts) found the link dead or the file another size; the
-- catalog leaves the variant out until the check finds it alive again.
--
-- Such a CIA is region-free: region 'ALL', which the app takes on any console (resolve_cia falls
-- back to the first variant). SQLite cannot change a CHECK, so the table is built again.

CREATE TABLE variants_new (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  slug            TEXT    NOT NULL REFERENCES translations (slug) ON DELETE CASCADE,
  region          TEXT    NOT NULL CHECK (region IN ('EUR', 'USA', 'JPN', 'KOR', 'CHN', 'TWN', 'ALL')),
  title_id        TEXT    NOT NULL CHECK (length(title_id) = 16 AND title_id NOT GLOB '*[^0-9A-F]*'),
  product_code    TEXT,
  game_version    INTEGER CHECK (game_version >= 0),
  file_key        TEXT    NOT NULL UNIQUE,
  file_size       INTEGER NOT NULL CHECK (file_size > 0),
  file_sha256     TEXT    NOT NULL CHECK (length(file_sha256) = 64 AND file_sha256 NOT GLOB '*[^0-9a-f]*'),
  data_key        TEXT,
  data_size       INTEGER CHECK (data_size > 0),
  data_sha256     TEXT
    CHECK (length(data_sha256) = 64 AND data_sha256 NOT GLOB '*[^0-9a-f]*'),
  data_dir        TEXT
    CHECK (data_dir IS NULL OR (data_dir GLOB '3ds/[a-z0-9]*' AND data_dir NOT GLOB '*[^A-Za-z0-9/_.-]*' AND data_dir NOT GLOB '*..*'
           AND data_dir NOT GLOB '*/' AND data_dir NOT GLOB '*//*' AND data_dir NOT GLOB '3ds/3ds-ua-hub*'
           AND data_key IS NOT NULL AND data_size IS NOT NULL AND data_sha256 IS NOT NULL)),
  fallback_url    TEXT
    CHECK (fallback_url GLOB 'http://?*' OR fallback_url GLOB 'https://?*'),
  fallback_size   INTEGER CHECK (fallback_size > 0),
  fallback_sha256 TEXT
    CHECK (length(fallback_sha256) = 64 AND fallback_sha256 NOT GLOB '*[^0-9a-f]*'),
  qr_url          TEXT
    CHECK (qr_url IS NULL OR ((qr_url GLOB 'http://?*' OR qr_url GLOB 'https://?*') AND length(qr_url) <= 200
                              AND qr_url NOT GLOB '*[^!-~]*')),
  -- the CIA's own server; only for a CIA key, and then without data on the SD card
  file_url        TEXT
    CHECK (file_url IS NULL OR ((file_url GLOB 'http://?*' OR file_url GLOB 'https://?*') AND length(file_url) <= 1000
                                AND file_key GLOB '*/cia/*' AND data_key IS NULL)),
  link_broken_at  TEXT    CHECK (link_broken_at IS NULL OR file_url IS NOT NULL),
  link_checked_at TEXT,   -- the last daily check of file_url (src/links.ts)
  UNIQUE (slug, region, title_id)
);

INSERT INTO variants_new (id, slug, region, title_id, product_code, game_version, file_key, file_size, file_sha256,
                          data_key, data_size, data_sha256, data_dir, fallback_url, fallback_size, fallback_sha256, qr_url)
SELECT id, slug, region, title_id, product_code, game_version, file_key, file_size, file_sha256,
       data_key, data_size, data_sha256, data_dir, fallback_url, fallback_size, fallback_sha256, qr_url
FROM variants;

DROP TABLE variants;
ALTER TABLE variants_new RENAME TO variants;

CREATE INDEX variants_slug ON variants (slug);
CREATE UNIQUE INDEX variants_data_key ON variants (data_key);

-- as in 0008
CREATE TRIGGER variants_fallback_insert BEFORE INSERT ON variants
WHEN NOT ((NEW.fallback_url IS NULL AND NEW.fallback_size IS NULL AND NEW.fallback_sha256 IS NULL)
          OR (NEW.fallback_url IS NOT NULL AND NEW.fallback_size IS NOT NULL AND NEW.fallback_sha256 IS NOT NULL
              AND (NEW.game_version IS NULL OR NEW.game_version = 0)))
BEGIN
  SELECT RAISE(ABORT, 'fallback_url, fallback_size and fallback_sha256 go together, and not with a game_version above 0');
END;

CREATE TRIGGER variants_fallback_update BEFORE UPDATE ON variants
WHEN NOT ((NEW.fallback_url IS NULL AND NEW.fallback_size IS NULL AND NEW.fallback_sha256 IS NULL)
          OR (NEW.fallback_url IS NOT NULL AND NEW.fallback_size IS NOT NULL AND NEW.fallback_sha256 IS NOT NULL
              AND (NEW.game_version IS NULL OR NEW.game_version = 0)))
BEGIN
  SELECT RAISE(ABORT, 'fallback_url, fallback_size and fallback_sha256 go together, and not with a game_version above 0');
END;

-- What a submission brings: a Luma patch (zip uploaded to R2) or a CIA by link. For a CIA,
-- patch_size is the link's size as the Worker found it and patch_sha256 the sha256 of nothing
-- until the GitHub Action reads the file; variants_json is [] until then.
ALTER TABLE submissions ADD COLUMN format TEXT NOT NULL DEFAULT 'patch' CHECK (format IN ('patch', 'cia'));
ALTER TABLE submissions ADD COLUMN cia_url TEXT
  CHECK (cia_url IS NULL OR ((cia_url GLOB 'http://?*' OR cia_url GLOB 'https://?*') AND length(cia_url) <= 1000));
