-- A translation's picture for the website: the game's box art or similar, JPEG or PNG, much
-- sharper than the 400x120 banner the console shows. Optional; the site falls back to the banner.
-- The file lives at <slug>/web.<jpg|png>.
ALTER TABLE translations ADD COLUMN web_image_sha256 TEXT CHECK (web_image_sha256 IS NULL OR (length(web_image_sha256) = 64 AND web_image_sha256 NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE translations ADD COLUMN web_image_type TEXT CHECK (web_image_type IN ('jpg', 'png'));

-- What a submission declared for it (NULL: none).
ALTER TABLE submissions ADD COLUMN web_size INTEGER;
ALTER TABLE submissions ADD COLUMN web_sha256 TEXT;
