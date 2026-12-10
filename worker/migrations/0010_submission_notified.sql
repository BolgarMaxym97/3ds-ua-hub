-- When the moderator's Telegram got the submission; NULL in review: the hourly Cron sends it again.
ALTER TABLE submissions ADD COLUMN notified_at TEXT;
