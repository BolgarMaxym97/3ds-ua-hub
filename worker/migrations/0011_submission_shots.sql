-- Screenshots a submission brings (optional, up to 6): what the form declared, in order -
-- [{"size":..,"sha256":"..","caption":".."|null}] - and their bytes in all, for the R2 quota.
ALTER TABLE submissions ADD COLUMN shots_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE submissions ADD COLUMN shots_size INTEGER NOT NULL DEFAULT 0;
