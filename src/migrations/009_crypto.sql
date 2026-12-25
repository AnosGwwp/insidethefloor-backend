-- Crypto payments through NOWPayments, next to Stripe.
-- A paid crypto order becomes a subscriptions row (provider 'crypto') covering one month or one year,
-- so every access check keeps working unchanged. Crypto cannot be charged again automatically,
-- so those rows never renew (cancel_at_period_end = true); paying again adds another period.

ALTER TABLE subscriptions ADD COLUMN provider text NOT NULL DEFAULT 'stripe';
ALTER TABLE payments ADD COLUMN provider text NOT NULL DEFAULT 'stripe';

CREATE TABLE crypto_orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),   -- sent to NOWPayments as order_id
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan           text NOT NULL,                                 -- yearly | monthly
  price_usd      numeric(10, 2) NOT NULL,
  invoice_id     text,                                          -- NOWPayments invoice id
  payment_id     text,                                          -- NOWPayments payment id, once the buyer picks a coin
  status         text NOT NULL DEFAULT 'created',               -- created, then NOWPayments' payment_status
  pay_currency   text,
  pay_amount     text,
  actually_paid  text,
  period_end     timestamptz,                                   -- set once access was granted (never granted twice)
  paid_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crypto_orders_user_idx ON crypto_orders(user_id, created_at DESC);
