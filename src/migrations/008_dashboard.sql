-- What a member keeps on their dashboard: the people and stocks they follow, the stocks they own,
-- their alert choices and whether they have seen the welcome tour. One small JSON object per account.
CREATE TABLE IF NOT EXISTS user_settings (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
