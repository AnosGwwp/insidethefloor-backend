-- Profile pages read a person's or fund's trades from the feed by name, newest first, and count them.
-- Without this, every profile view scans the whole trades table (hundreds of thousands of rows once funds are in).
CREATE INDEX IF NOT EXISTS trades_name_idx ON trades (lower(name), trade_date DESC, filing_date DESC, id);

-- The provider's original item was stored as a JSON string ("{\"name\":…}") instead of an object. Turn those into objects.
UPDATE trades SET raw = (raw #>> '{}')::jsonb WHERE jsonb_typeof(raw) = 'string' AND left(raw #>> '{}', 1) = '{';
