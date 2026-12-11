-- Politician profiles, sent by the data provider (POST /api/profiles). Each POST merges into `data`:
-- the sections it contains replace the old ones, everything else stays.
CREATE TABLE profiles (
  slug        text PRIMARY KEY,
  name        text NOT NULL,
  data        jsonb NOT NULL,
  raw         jsonb NOT NULL,              -- the last payload exactly as sent, for checking what arrived
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Profiles without their own trade list fall back to the trade feed, matched by name.
CREATE INDEX trades_name_idx ON trades (lower(name));
