-- History of each politician's holdings and trades. A row is written whenever a POST /api/profiles
-- changes one of those sections (a POST that sends the same data again writes nothing).
-- Rows are kept when a profile is deleted, so the record survives.
CREATE TABLE profile_changes (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        text NOT NULL,
  section     text NOT NULL CHECK (section IN ('holdings', 'trades')),
  changed_at  timestamptz NOT NULL DEFAULT now(),
  added       int NOT NULL,
  removed     int NOT NULL,
  changed     int NOT NULL,
  diff        jsonb NOT NULL,              -- { added: [...], removed: [...], changed: [{ before, after }] }
  snapshot    jsonb                        -- holdings only: the whole list as it was after this change
);

CREATE INDEX profile_changes_slug_idx ON profile_changes (slug, id DESC);
