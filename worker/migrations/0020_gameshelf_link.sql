-- A translation the catalog had before Game Shelf offered it (gameshelf_items.status 'skipped') can be
-- linked to its Game Shelf id by hand: scripts/gameshelf-link.mjs prints the command. From then on a
-- new file there becomes an update of `linked_slug`, never a second translation (src/gameshelf.ts).
-- Linking sets revision to 0: the next read of the catalog compares the Title IDs and remembers the
-- file as it is now, importing nothing.
ALTER TABLE gameshelf_items ADD COLUMN linked_slug TEXT;

-- One source for a translation.
CREATE UNIQUE INDEX gameshelf_items_linked ON gameshelf_items (linked_slug) WHERE linked_slug IS NOT NULL;

CREATE TRIGGER gameshelf_items_link BEFORE UPDATE OF linked_slug ON gameshelf_items
WHEN NEW.linked_slug IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'link: only a skipped item can be linked') WHERE OLD.status <> 'skipped' OR NEW.status <> 'skipped';
  SELECT RAISE(ABORT, 'link: set revision = 0 too') WHERE NEW.revision <> 0;
  SELECT RAISE(ABORT, 'link: no such translation') WHERE NOT EXISTS (SELECT 1 FROM translations WHERE slug = NEW.linked_slug);
  SELECT RAISE(ABORT, 'link: the translation is a CIA')
    WHERE EXISTS (SELECT 1 FROM translations WHERE slug = NEW.linked_slug AND kind <> 'patch');
  SELECT RAISE(ABORT, 'link: the translation has an owner, who updates it on the website')
    WHERE EXISTS (SELECT 1 FROM translations WHERE slug = NEW.linked_slug AND (owner_email IS NOT NULL OR owner_token_hash IS NOT NULL));
  SELECT RAISE(ABORT, 'link: the translation already comes from another Game Shelf id')
    WHERE EXISTS (SELECT 1 FROM submissions s JOIN gameshelf_items g ON g.gs_id = s.gs_id
                  WHERE s.slug = NEW.linked_slug AND s.source = 'gameshelf' AND s.status IN ('reserved', 'validating', 'review', 'published')
                    AND g.gs_id <> NEW.gs_id AND g.status <> 'skipped');
END;
