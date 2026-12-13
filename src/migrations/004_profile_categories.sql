-- Profiles for every tracker, not only politicians. The category also picks the website address:
-- politician → /politicians/…, billionaire → /billionaires/…, hedge-fund → /hedge-funds/…,
-- investment-fund → /investment-funds/…  Existing profiles were all politicians.
ALTER TABLE profiles ADD COLUMN category text NOT NULL DEFAULT 'politician'
  CHECK (category IN ('politician', 'billionaire', 'hedge-fund', 'investment-fund'));

CREATE INDEX profiles_category_idx ON profiles (category, name);
