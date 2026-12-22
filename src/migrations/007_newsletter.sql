-- Emails from the homepage's "Get our free monthly newsletter" form. Email only: nothing else is asked for or kept.
CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  email text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
