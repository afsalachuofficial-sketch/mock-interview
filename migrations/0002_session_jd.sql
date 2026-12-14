-- Keep the job description with each interview so "Re-interview" can prefill it.
ALTER TABLE sessions ADD COLUMN jd TEXT;
