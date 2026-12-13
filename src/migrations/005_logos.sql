-- Logo tiles for tickers the website has no built-in logo for. image NULL = the source has no logo
-- for this ticker (asked again after a week, in case one appears).
CREATE TABLE logos (
  ticker text PRIMARY KEY,
  image bytea,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
