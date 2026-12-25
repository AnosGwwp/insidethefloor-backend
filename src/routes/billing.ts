// Stripe Checkout (start a membership), Customer Portal (manage it), crypto payments through NOWPayments,
// payment history, and the Stripe and NOWPayments webhooks.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Plan } from '../config.ts';
import { browserGuard, fail, readJson, requireUser, type AppEnv, type Deps } from '../context.ts';
import { currentSubscription, grantsAccess, hasAccess } from '../lib/access.ts';
import { handleStripeEvent } from '../lib/billing.ts';
import { applyPayment, createInvoice, getPayment, validIpnSignature } from '../lib/nowpayments.ts';
import { RateLimiter } from '../lib/ratelimit.ts';

export function billingRoutes(deps: Deps & { fetch?: typeof fetch }) {
  const { sql, stripe, config, log } = deps;
  const doFetch = deps.fetch ?? fetch;
  const cryptoByUser = new RateLimiter(10, 60 * 60_000);
  const np = config.nowpayments;
  // Crypto is offered when a key is set. With CRYPTO_TEST_EMAILS only to those accounts (`*` = everyone);
  // in the sandbox only to those accounts, so test payments don't hand out free memberships by accident.
  const cryptoFor = (email: string) =>
    !!np.apiKey &&
    (np.testEmails.includes('*') ||
      (np.testEmails.length ? np.testEmails.includes(email.toLowerCase()) : !np.sandbox));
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

  // Which ways to pay are switched on, so the checkout only offers what works.
  app.get('/options', (c) =>
    c.json({ card: !!config.prices.yearly, crypto: cryptoFor(c.get('user')!.email) ? { prices: np.prices } : null }),
  );

  // Crypto: one month or one year, paid once on NOWPayments' page. It does not renew by itself;
  // paying again while crypto access is still running adds the new period after it.
  app.post('/crypto', async (c) => {
    const user = c.get('user')!;
    if (!cryptoFor(user.email)) return fail(c, 503, 'Crypto payments are not set up yet.');
    const body = await readJson(c);
    const plan: Plan = body.plan === 'monthly' ? 'monthly' : 'yearly';
    const sub = await currentSubscription(sql, user.id);
    if (grantsAccess(sub) && sub!.provider !== 'crypto')
      return fail(c, 409, 'You already have an active membership. Manage it from your account.', { code: 'already_member' });
    const wait = cryptoByUser.hit(user.id);
    if (wait) return fail(c, 429, 'Too many payment attempts. Try again later.', { retryAfter: wait });

    const amount = config.nowpayments.prices[plan];
    const [order] = await sql<{ id: string }[]>`
      INSERT INTO crypto_orders (user_id, plan, price_usd) VALUES (${user.id}, ${plan}, ${amount}) RETURNING id`;
    try {
      const inv = await createInvoice(doFetch, config, {
        orderId: order!.id,
        plan,
        amount,
        successUrl: `${config.siteUrl}/checkout?done=1&plan=${plan}&crypto=1`,
        cancelUrl: `${config.siteUrl}/checkout?plan=${plan}&canceled=1`,
      });
      await sql`UPDATE crypto_orders SET invoice_id = ${inv.id}, updated_at = now() WHERE id = ${order!.id}`;
      return c.json({ url: inv.url });
    } catch (e) {
      log('nowpayments: invoice failed', (e as Error).message);
      await sql`UPDATE crypto_orders SET status = 'invoice_failed', updated_at = now() WHERE id = ${order!.id}`;
      return fail(c, 502, 'Couldn’t open the crypto payment page. Please try again in a minute.');
    }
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
      SELECT id, status, amount_paid, amount_due, currency, number, hosted_invoice_url, invoice_pdf, period_end, created_at, provider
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
        provider: r.provider,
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

/**
 * POST /api/nowpayments/ipn — NOWPayments calls this on every payment status change. The signature is
 * checked, then the payment is fetched again from NOWPayments and only that answer is acted on.
 */
export function nowpaymentsIpnRoute(deps: Deps & { fetch?: typeof fetch }) {
  const { sql, config, log } = deps;
  const doFetch = deps.fetch ?? fetch;
  const app = new Hono<AppEnv>();
  app.post('/', bodyLimit({ maxSize: 64 * 1024, onError: (c) => fail(c, 413, 'Request too large.') }), async (c) => {
    if (!config.nowpayments.apiKey || !config.nowpayments.ipnSecret) return fail(c, 503, 'Crypto payments are not set up.');
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(await c.req.text());
    } catch {
      return fail(c, 400, 'Bad JSON.');
    }
    if (!payload || typeof payload !== 'object' || !validIpnSignature(payload, c.req.header('x-nowpayments-sig'), config.nowpayments.ipnSecret))
      return fail(c, 400, 'Bad signature.');
    const paymentId = String(payload.payment_id ?? '');
    if (!/^\d{1,20}$/.test(paymentId)) return c.json({ received: true, ignored: true });
    // If this throws, NOWPayments gets a 500 and tries again later.
    const payment = await getPayment(doFetch, config, paymentId);
    const result = await applyPayment(sql, payment, log);
    log(`nowpayments: payment ${paymentId} ${payment.payment_status}${result.granted ? ' -> access granted' : ''}`);
    return c.json({ received: true });
  });
  return app;
}
