-- Whether the author lets partner websites (/v1/partner/*, src/partner.ts) have the translation:
-- the upload form's «Дозволити розміщувати на партнерських платформах», on by default. 0: the
-- partner catalog leaves it out and its files answer 404 there. What is in the catalog already stays allowed.
ALTER TABLE translations ADD COLUMN partners_allowed INTEGER NOT NULL DEFAULT 1 CHECK (partners_allowed IN (0, 1));
