-- Why the files of a submission did not get through: the last failure, "<time> <CODE> <part>: <details>".
-- Written by the Worker when it refuses a file, by the browser's report when the connection broke
-- (POST /v1/submissions/<id>/problem), and by the hourly Cron, which adds what never arrived.
-- For the moderator only: the author never sees it.
ALTER TABLE submissions ADD COLUMN upload_error TEXT;
