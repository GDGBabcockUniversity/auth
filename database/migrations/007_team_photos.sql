-- Phase 5: team member photos stored here instead of linked from elsewhere.
-- Additive migration — applied on top of 004_team.sql.
-- Idempotent (safe to re-run), same conventions as prior migrations.
--
-- Why: team_members.image_url was the only way to set a photo, so the admin
-- UI could offer nothing but a text box — whoever edited the roster had to
-- host the image somewhere first and hope the framing survived the card's
-- fixed square crop. Admins now upload and crop in the browser and the
-- result lands here.
--
-- A SIDE TABLE, not a column on team_members: the roster is read with
-- SELECT * in several places, and image bytes have no business riding along
-- with every listing.
--
-- image_url stays the single source of truth for where a photo lives — this
-- table's endpoint just writes a URL back into it. Members whose photo is an
-- external link keep working untouched, and so does pasting one by hand.
CREATE TABLE IF NOT EXISTS team_member_photos (
  team_member_id UUID PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,               -- image/jpeg | image/webp | image/png
  bytes BYTEA NOT NULL,
  width INTEGER,
  height INTEGER,
  byte_size INTEGER,                -- decoded length, for cheap cache/ETag checks
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
