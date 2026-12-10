-- Accounts, sessions, Stripe billing and the trade feed.

CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              text NOT NULL UNIQUE,          -- stored lower-case
  password_hash      text NOT NULL,
  stripe_customer_id text UNIQUE,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Only a SHA-256 of the cookie token is stored, so a database leak does not leak sessions.
CREATE TABLE sessions (
  token_hash  text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  user_agent  text,
  ip          text
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expires_idx ON sessions(expires_at);

-- One row per Stripe subscription, kept in sync from Stripe webhooks.
CREATE TABLE subscriptions (
  id                   text PRIMARY KEY,            -- sub_...
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status               text NOT NULL,               -- active, trialing, past_due, canceled, ...
  plan                 text,                        -- yearly | monthly
  price_id             text,
  current_period_end   timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  canceled_at          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_user_idx ON subscriptions(user_id);

-- One row per Stripe invoice: the payment history shown on the account page.
CREATE TABLE payments (
  id                 text PRIMARY KEY,              -- in_...
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id    text,
  status             text NOT NULL,                 -- paid, open, uncollectible, void ...
  amount_due         integer NOT NULL DEFAULT 0,    -- in cents
  amount_paid        integer NOT NULL DEFAULT 0,    -- in cents
  currency           text NOT NULL DEFAULT 'usd',
  number             text,
  hosted_invoice_url text,
  invoice_pdf        text,
  period_end         timestamptz,
  created_at         timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_user_idx ON payments(user_id, created_at DESC);

-- Stripe event ids already handled (Stripe can deliver the same event more than once).
CREATE TABLE stripe_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Trades sent by the data provider.
CREATE TABLE trades (
  id           text PRIMARY KEY,
  name         text NOT NULL,
  ticker       text NOT NULL,
  action       text NOT NULL DEFAULT '',
  size         text NOT NULL DEFAULT '',
  trade_date   text NOT NULL DEFAULT '',
  filing_date  text NOT NULL DEFAULT '',
  category     text NOT NULL DEFAULT '',
  raw          jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trades_order_idx ON trades(filing_date DESC, received_at DESC);
CREATE INDEX trades_ticker_idx ON trades(ticker);
