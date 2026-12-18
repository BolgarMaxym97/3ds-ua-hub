-- Letters the feedback form (src/feedback.ts) sent to translations' owners, per translation per
-- day (UTC): caps them, so nobody spends Brevo's free daily allowance on someone's inbox. The
-- reports themselves are not kept: they go straight to the moderator's Telegram. The hourly Cron
-- forgets the days gone by.
CREATE TABLE feedback_sends (
  day  TEXT    NOT NULL,
  slug TEXT    NOT NULL,
  sent INTEGER NOT NULL,
  PRIMARY KEY (day, slug)
);
