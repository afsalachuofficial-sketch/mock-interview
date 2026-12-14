-- Video interview (camera on) or voice only (no camera). NULL on older interviews.
ALTER TABLE sessions ADD COLUMN call_type TEXT;
