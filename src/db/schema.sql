CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live',
  venue TEXT,
  team_a TEXT,
  team_b TEXT,
  format TEXT,
  current_cycle INT NOT NULL DEFAULT 1,
  current_innings INT NOT NULL DEFAULT 1,
  current_over INT NOT NULL DEFAULT 0,
  last_seq INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE matches ADD COLUMN IF NOT EXISTS current_cycle INT NOT NULL DEFAULT 1;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS last_seq INT NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS venue TEXT;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS team_a TEXT;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS team_b TEXT;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS format TEXT;

CREATE TABLE IF NOT EXISTS balls (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INT NOT NULL,
  cycle INT NOT NULL DEFAULT 1,
  innings INT NOT NULL,
  over INT NOT NULL,
  ball_in_over INT NOT NULL,
  batsman TEXT NOT NULL,
  non_striker TEXT,
  bowler TEXT NOT NULL,
  batting_team TEXT,
  runs INT NOT NULL,
  extras INT NOT NULL DEFAULT 0,
  is_legal BOOLEAN NOT NULL,
  is_wicket BOOLEAN NOT NULL,
  dismissed_batsman TEXT,
  dismissal_text TEXT,
  commentary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, seq)
);

ALTER TABLE balls ADD COLUMN IF NOT EXISTS cycle INT NOT NULL DEFAULT 1;
ALTER TABLE balls ADD COLUMN IF NOT EXISTS dismissed_batsman TEXT;
ALTER TABLE balls ADD COLUMN IF NOT EXISTS non_striker TEXT;
ALTER TABLE balls ADD COLUMN IF NOT EXISTS dismissal_text TEXT;
ALTER TABLE balls ADD COLUMN IF NOT EXISTS batting_team TEXT;

CREATE TABLE IF NOT EXISTS predictions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INT NOT NULL DEFAULT 1,
  innings INT NOT NULL,
  over INT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points_awarded INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, match_id, cycle, innings, over)
);

ALTER TABLE predictions ADD COLUMN IF NOT EXISTS cycle INT NOT NULL DEFAULT 1;
ALTER TABLE predictions DROP CONSTRAINT IF EXISTS predictions_user_id_match_id_innings_over_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_predictions_unique_cycle
  ON predictions (user_id, match_id, cycle, innings, over);

CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_match_created
  ON chat_messages (match_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_balls_match_cycle_innings_over
  ON balls (match_id, cycle, innings, over);

CREATE INDEX IF NOT EXISTS idx_predictions_match_cycle_innings_over
  ON predictions (match_id, cycle, innings, over);

CREATE TABLE IF NOT EXISTS innings_summaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INT NOT NULL,
  innings INT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, cycle, innings)
);

CREATE TABLE IF NOT EXISTS llm_usage (
  day DATE PRIMARY KEY,
  total_calls INT NOT NULL DEFAULT 0,
  commentary_calls INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

UPDATE matches m
SET last_seq = GREATEST(
  m.last_seq,
  COALESCE((SELECT MAX(seq) FROM balls b WHERE b.match_id = m.id), 0)
);
