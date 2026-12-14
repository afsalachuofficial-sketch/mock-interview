-- Users: one row per Google account.
CREATE TABLE users (
  id TEXT PRIMARY KEY,                 -- Google "sub"
  email TEXT NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL,
  age_confirmed_at INTEGER,            -- 18+ confirmation
  consent_at INTEGER,                  -- privacy notice accepted (DPDP/GDPR)
  consent_version TEXT,
  camera_consent INTEGER NOT NULL DEFAULT 0,
  onboarded_at INTEGER,
  profile_json TEXT,                   -- role family, level, providers
  last_seen_at INTEGER,
  session_epoch INTEGER NOT NULL DEFAULT 0   -- bump to sign out everywhere
);

-- Encrypted API keys. Never sent back to the browser.
CREATE TABLE api_keys (
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,              -- gemini | openai | anthropic
  ciphertext TEXT NOT NULL,            -- AES-GCM, base64
  iv TEXT NOT NULL,
  hint TEXT NOT NULL,                  -- last 4 characters, for display
  verified_at INTEGER,
  models_json TEXT,                    -- models this key can use
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider)
);

-- Resume text extracted from the uploaded PDF (the PDF itself is not stored).
CREATE TABLE resumes (
  user_id TEXT PRIMARY KEY,
  file_name TEXT,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Interview sessions. The transcript is autosaved during the call.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL,                -- in_call | scoring | scored | scoring_failed
  company TEXT, role TEXT,
  role_family TEXT, level TEXT, round TEXT, length_min INTEGER,
  provider TEXT, mode TEXT,
  brief TEXT,
  interviewer TEXT,
  transcript_json TEXT NOT NULL DEFAULT '[]',
  events_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT,
  delivery_json TEXT,
  camera_json TEXT,
  score_error TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id, started_at DESC);

-- Camera snapshots kept for the report (auto-deleted after the retention period).
CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  data_url TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX snapshots_session ON snapshots(session_id);
CREATE INDEX snapshots_age ON snapshots(created_at);

-- Product funnel events (no content, no keys).
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  name TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX events_name ON events(name, created_at);

-- Client and server error log (no content, no keys).
CREATE TABLE errors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  kind TEXT NOT NULL,
  message TEXT,
  created_at INTEGER NOT NULL
);

-- Config overrides (model lists, prompts). Editable without redeploy.
CREATE TABLE config (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Simple per-user rate limits.
CREATE TABLE rate (
  user_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (user_id, bucket)
);
