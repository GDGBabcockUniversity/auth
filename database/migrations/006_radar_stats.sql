-- Phase 4: RADAR stats — per-day activity, richer reads, and author linkage.
-- Additive migration — applied on top of 003_radar.sql.
-- Idempotent (safe to re-run), same conventions as prior migrations.
--
-- Why: radar_game_scores already keeps one row per play with played_at, so
-- game history is intact. Reading history was not — radar_reads is one row
-- per (user, slug) whose read_at is overwritten on every re-read, so the only
-- date it carries is the most recent touch. And nothing anywhere recorded
-- activity per day, which is what streaks, "busiest month", and any
-- year-windowed Wrapped number actually need.

-- ── radar_reads: keep the first read, and count repeats ────────────────────
ALTER TABLE radar_reads
  ADD COLUMN IF NOT EXISTS first_read_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE radar_reads
  ADD COLUMN IF NOT EXISTS read_count INTEGER NOT NULL DEFAULT 1;

-- Backfill: read_at is the only timestamp that survived, so it becomes the
-- first_read_at seed. For anything read more than once this is an UPPER BOUND
-- (the true first read is earlier and unrecoverable) — treat pre-migration
-- reading dates as approximate.
UPDATE radar_reads SET first_read_at = read_at WHERE first_read_at IS NULL;

-- ── Per-day activity roll-up ───────────────────────────────────────────────
-- One row per member per UTC day. Written by RadarModel on every read/score,
-- and reconstructable for the past from radar_game_scores (see the backfill
-- script in the radar repo). This is the table streaks are computed from.
CREATE TABLE IF NOT EXISTS radar_activity_days (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  reads INTEGER NOT NULL DEFAULT 0,      -- distinct read events that day
  plays INTEGER NOT NULL DEFAULT 0,      -- game plays that day
  seconds INTEGER NOT NULL DEFAULT 0,    -- active reading seconds that day
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_radar_activity_days_day
  ON radar_activity_days (day);

-- ── Article → author linkage, synced from Sanity ───────────────────────────
-- RADAR's content (and therefore authorship) lives in Sanity, while reads
-- live here keyed by slug. This table is the join: a periodic sync from the
-- radar repo writes it, and writer-side stats become
-- radar_reads ⋈ radar_article_authors ⋈ users(lower(email)).
--
-- author_user_id comes from the optional platformUserId field on the Sanity
-- author document. Deliberately an opaque platform UUID and NOT an email:
-- RADAR's Sanity client reads with no token over the public CDN, so the
-- dataset is world-readable and anything stored on an author document is
-- published. Authors without the field still power chapter-level counts,
-- they just can't be attributed to a platform profile.
--
-- slug is the canonical READING PATH the tracker sends, not the bare Sanity
-- slug — "/articles/foo", "/series/bar/ep-1", "/posts/baz", "/issues/5" — so
-- it joins radar_reads.slug on equality.
CREATE TABLE IF NOT EXISTS radar_article_authors (
  slug TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  title TEXT,
  kind TEXT NOT NULL DEFAULT 'article',  -- article | episode | post | issue
  published_at TIMESTAMP WITH TIME ZONE,
  synced_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (slug, author_name)        -- a piece can have co-authors
);

CREATE INDEX IF NOT EXISTS idx_radar_article_authors_user
  ON radar_article_authors (author_user_id);
CREATE INDEX IF NOT EXISTS idx_radar_article_authors_slug
  ON radar_article_authors (slug);
