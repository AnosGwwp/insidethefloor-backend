// Keeps the database in step with Stripe. Webhook events only say *what* changed; the current
// object is always fetched from Stripe, so events arriving late or out of order cannot undo newer state.
import type Stripe from 'stripe';
import type { Config, Plan } from '../config.ts';
import type { Sql } from '../db.ts';

/** The parts of the Stripe SDK this app uses (lets tests pass a fake). */
export type StripeClient = {
  customers: { create(params: Stripe.CustomerCreateParams): Promise<{ id: string }> };
  checkout: { sessions: { create(params: Stripe.Checkout.SessionCreateParams): Promise<{ id: string; url: string | null }> } };
  billingPortal: { sessions: { create(params: Stripe.BillingPortal.SessionCreateParams): Promise<{ url: string }> } };
  subscriptions: { retrieve(id: string): Promise<Stripe.Subscription> };
  invoices: { retrieve(id: string): Promise<Stripe.Invoice> };
  webhooks: { constructEvent(payload: string, header: string, secret: string): Stripe.Event };
};

const idOf = (x: string | { id: string } | null | undefined) => (typeof x === 'string' ? x : (x?.id ?? null));
const date = (unix: number | null | undefined) => (unix ? new Date(unix * 1000) : null);

export function planFor(config: Config, priceId: string | null, interval?: string | null): Plan | null {
  if (priceId && priceId === config.prices.yearly) return 'yearly';
  if (priceId && priceId === config.prices.monthly) return 'monthly';
  if (interval === 'year') return 'yearly';
  if (interval === 'month') return 'monthly';
  return null;
}

async function userIdFor(sql: Sql, customerId: string | null, metadataUserId?: string): Promise<string | null> {
  if (customerId) {
    const [u] = await sql<{ id: string }[]>`SELECT id FROM users WHERE stripe_customer_id = ${customerId}`;
    if (u) return u.id;
  }
  if (metadataUserId && /^[0-9a-f-]{36}$/i.test(metadataUserId)) {
    const [u] = await sql<{ id: string }[]>`
      UPDATE users SET stripe_customer_id = COALESCE(stripe_customer_id, ${customerId}), updated_at = now()
      WHERE id = ${metadataUserId} RETURNING id`;
    if (u) return u.id;
  }
  return null;
}

export async function syncSubscription(sql: Sql, stripe: StripeClient, config: Config, subscriptionId: string, log = console.warn) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const userId = await userIdFor(sql, idOf(sub.customer), sub.metadata?.user_id);
  if (!userId) {
    log(`stripe: subscription ${sub.id} has no matching user (customer ${idOf(sub.customer)}), skipped`);
    return;
  }
  const items = sub.items?.data ?? [];
  const price = items[0]?.price;
  const periodEnd = Math.max(0, ...items.map((i) => i.current_period_end ?? 0));
  const plan = planFor(config, price?.id ?? null, price?.recurring?.interval);
  await sql`
    INSERT INTO subscriptions (id, user_id, status, plan, price_id, current_period_end, cancel_at_period_end, canceled_at, created_at)
    VALUES (${sub.id}, ${userId}, ${sub.status}, ${plan}, ${price?.id ?? null}, ${date(periodEnd)},
            ${sub.cancel_at_period_end || !!sub.cancel_at}, ${date(sub.canceled_at)}, ${date(sub.created) ?? new Date()})
    ON CONFLICT (id) DO UPDATE SET
      user_id = EXCLUDED.user_id, status = EXCLUDED.status, plan = EXCLUDED.plan, price_id = EXCLUDED.price_id,
      current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = EXCLUDED.cancel_at_period_end,
      canceled_at = EXCLUDED.canceled_at, updated_at = now()`;
}

export async function syncInvoice(sql: Sql, stripe: StripeClient, invoiceId: string, log = console.warn) {
  const inv = await stripe.invoices.retrieve(invoiceId);
  const subscriptionId = idOf(inv.parent?.subscription_details?.subscription);
  const userId = await userIdFor(sql, idOf(inv.customer), inv.parent?.subscription_details?.metadata?.user_id);
  if (!userId || !inv.id) {
    log(`stripe: invoice ${inv.id} has no matching user (customer ${idOf(inv.customer)}), skipped`);
    return;
  }
  await sql`
    INSERT INTO payments (id, user_id, subscription_id, status, amount_due, amount_paid, currency, number,
                          hosted_invoice_url, invoice_pdf, period_end, created_at)
    VALUES (${inv.id}, ${userId}, ${subscriptionId}, ${inv.status ?? 'draft'}, ${inv.amount_due}, ${inv.amount_paid},
            ${inv.currency}, ${inv.number}, ${inv.hosted_invoice_url ?? null}, ${inv.invoice_pdf ?? null},
            ${date(inv.period_end)}, ${date(inv.created) ?? new Date()})
    ON CONFLICT (id) DO UPDATE SET
      status = EXCLUDED.status, amount_due = EXCLUDED.amount_due, amount_paid = EXCLUDED.amount_paid,
      number = EXCLUDED.number, hosted_invoice_url = EXCLUDED.hosted_invoice_url, invoice_pdf = EXCLUDED.invoice_pdf,
      updated_at = now()`;
  return subscriptionId;
}

export const HANDLED_EVENTS = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.voided',
  'invoice.marked_uncollectible',
] as const;

/** Applies one verified Stripe event. Returns false if the event type is not one we act on. */
export async function handleStripeEvent(sql: Sql, stripe: StripeClient, config: Config, event: Stripe.Event): Promise<boolean> {
  switch (event.type) {
    case 'checkout.session.completed': {
      const s = event.data.object;
      if (s.mode !== 'subscription' || !s.subscription) return true;
      const customerId = idOf(s.customer);
      const userId = customerId ? await userIdFor(sql, customerId, s.client_reference_id ?? undefined) : null;
      await syncSubscription(sql, stripe, config, idOf(s.subscription)!);
      // The membership includes the monthly newsletter: put the member's email on the list.
      if (userId)
        await sql`INSERT INTO newsletter_subscribers (email) SELECT email FROM users WHERE id = ${userId} ON CONFLICT (email) DO NOTHING`;
      return true;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      await syncSubscription(sql, stripe, config, event.data.object.id);
      return true;
    case 'invoice.paid':
    case 'invoice.payment_failed':
    case 'invoice.voided':
    case 'invoice.marked_uncollectible': {
      if (!event.data.object.id) return true;
      const subscriptionId = await syncInvoice(sql, stripe, event.data.object.id);
      if (subscriptionId) await syncSubscription(sql, stripe, config, subscriptionId);
      return true;
    }
    default:
      return false;
  }
}
