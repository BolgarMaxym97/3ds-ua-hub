-- When the backup moderator (BACKUP_TG_ID) got the submission, because the moderator left it
-- undecided for BACKUP_AFTER_HOURS; from then on either of them may decide. NULL: not handed over.
ALTER TABLE submissions ADD COLUMN backup_notified_at TEXT;
