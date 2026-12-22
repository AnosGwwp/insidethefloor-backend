// Stripe Checkout (start a membership), Customer Portal (manage it), payment history, and the Stripe webhook.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Plan } from '../config.ts';
import { browserGuard, fail, readJson, requireUser, type AppEnv, type Deps } from '../context.ts';
import { hasAccess } from '../lib/access.ts';
import { handleStripeEvent } from '../lib/billing.ts';

export function billingRoutes(deps: Deps) {
  const { sql, stripe, config } = deps;
  const app = new Hono<AppEnv>();
  app.use(
    '*',
    browserGuard(deps),
    requireUser,
    bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 413, 'Request too large.') }),
  );

  async function customerFor(userId: string, email: string, existing: string | null): Promise<string> {
    if (existing) return existing;
    const customer = await stripe.customers.create({ email, metadata: { user_id: userId } });
    const [row] = await sql<{ stripe_customer_id: string }[]>`
      UPDATE users SET stripe_customer_id = COALESCE(stripe_customer_id, ${customer.id}), updated_at = now()
      WHERE id = ${userId} RETURNING stripe_customer_id`;
    return row!.stripe_customer_id;
  }

  app.post('/checkout', async (c) => {
    const user = c.get('user')!;
    const body = await readJson(c);
    const plan: Plan = body.plan === 'monthly' ? 'monthly' : 'yearly';
    const price = config.prices[plan];
    if (!price) return fail(c, 503, 'Payments are not set up yet.');
    if (await hasAccess(sql, user.id))
      return fail(c, 409, 'You already have an active membership. Manage it from your account.', { code: 'already_member' });

    const customer = await customerFor(user.id, user.email, user.stripe_customer_id);
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer,
      client_reference_id: user.id,
      line_items: [{ price, quantity: 1 }],
      subscription_data: { metadata: { user_id: user.id } },
      allow_promotion_codes: true,
      // The welcome page ("You're in"): Telegram channels, and the yearly offer for monthly members.
      success_url: `${config.siteUrl}/checkout?done=1&plan=${plan}`,
      cancel_url: `${config.siteUrl}/checkout?plan=${plan}&canceled=1`,
    });
    if (!session.url) return fail(c, 500, 'Stripe did not return a checkout page.');
    return c.json({ url: session.url });
  });

  app.post('/portal', async (c) => {
    const user = c.get('user')!;
    if (!user.stripe_customer_id) return fail(c, 400, 'No billing account yet. Choose a plan first.');
    const portal = await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: `${config.siteUrl}/account`,
    });
    return c.json({ url: portal.url });
  });

  app.get('/payments', async (c) => {
    const user = c.get('user')!;
    const rows = await sql`
      SELECT id, status, amount_paid, amount_due, currency, number, hosted_invoice_url, invoice_pdf, period_end, created_at
      FROM payments WHERE user_id = ${user.id} ORDER BY created_at DESC LIMIT 100`;
    return c.json({
      payments: rows.map((r) => ({
        id: r.id,
        status: r.status,
        amountPaid: r.amount_paid,
        amountDue: r.amount_due,
        currency: r.currency,
        number: r.number,
        invoiceUrl: r.hosted_invoice_url,
        pdfUrl: r.invoice_pdf,
        periodEnd: r.period_end,
        createdAt: r.created_at,
      })),
    });
  });

  return app;
}

/** POST /api/stripe/webhook — Stripe calls this directly; the signature is the authentication. */
export function stripeWebhookRoute(deps: Deps) {
  const { sql, stripe, config, log } = deps;
  const app = new Hono<AppEnv>();
  app.post('/', async (c) => {
    if (!config.stripeWebhookSecret) return fail(c, 503, 'Stripe webhook secret not set.');
    const payload = await c.req.text();
    let event;
    try {
      event = stripe.webhooks.constructEvent(payload, c.req.header('stripe-signature') ?? '', config.stripeWebhookSecret);
    } catch {
      return fail(c, 400, 'Bad signature.');
    }
    const [seen] = await sql`SELECT 1 FROM stripe_events WHERE id = ${event.id}`;
    if (seen) return c.json({ received: true, duplicate: true });
    // If this throws, Stripe gets a 500 and retries later.
    const handled = await handleStripeEvent(sql, stripe, config, event);
    await sql`INSERT INTO stripe_events (id, type) VALUES (${event.id}, ${event.type}) ON CONFLICT DO NOTHING`;
    if (handled) log(`stripe: ${event.type} ${event.id}`);
    return c.json({ received: true });
  });
  return app;
}
