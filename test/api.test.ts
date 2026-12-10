import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type Stripe from 'stripe';
import { createApp } from '../src/app.ts';
import { loadConfig, missingSettings } from '../src/config.ts';
import { browser, inDays, MEMBERS_SECRET, setup, SITE, subscription, TRADES_SECRET } from './helpers.ts';

const json = (r: Response): Promise<any> => r.json();

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(async () => {
  await t?.close();
});

const provider = (body: unknown, token = TRADES_SECRET) =>
  t.app.request('/api/trades', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

describe('accounts', () => {
  it('signs up, rejects duplicates and bad input', async () => {
    const b = browser(t.app);
    const r = await b.post('/api/auth/signup', { email: ' Ann@Example.com ', password: 'correct horse' });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.email, 'ann@example.com');
    assert.equal(r.body.hasAccess, false);
    assert.match(b.cookie, /^itp_session=/);
    const cookieHeader = r.headers.get('set-cookie')!;
    assert.match(cookieHeader, /HttpOnly/);
    assert.match(cookieHeader, /SameSite=Lax/);

    assert.equal((await browser(t.app).post('/api/auth/signup', { email: 'ann@example.com', password: 'another one' })).status, 409);
    assert.equal((await browser(t.app).post('/api/auth/signup', { email: 'nope', password: 'long enough' })).status, 400);
    assert.equal((await browser(t.app).post('/api/auth/signup', { email: 'b@example.com', password: 'short' })).status, 400);

    const [row] = await t.sql`SELECT password_hash FROM users WHERE email = 'ann@example.com'`;
    assert.match(row!.password_hash, /^scrypt\$/);
    const [s] = await t.sql`SELECT token_hash FROM sessions LIMIT 1`;
    assert.ok(!b.cookie.includes(s!.token_hash), 'raw token is not stored');
  });

  it('logs in and out', async () => {
    const b = browser(t.app);
    assert.equal((await b.post('/api/auth/login', { email: 'ann@example.com', password: 'wrong password' })).status, 401);
    assert.equal((await b.post('/api/auth/login', { email: 'ghost@example.com', password: 'whatever1' })).status, 401);
    const ok = await b.post('/api/auth/login', { email: 'ANN@example.com', password: 'correct horse' });
    assert.equal(ok.status, 200);
    assert.equal((await b.get('/api/auth/me')).body.user.email, 'ann@example.com');
    const saved = b.cookie;
    assert.equal((await b.post('/api/auth/logout')).status, 200);
    assert.equal((await b.get('/api/auth/me')).body.user, null);
    // The old token no longer works even if someone kept it.
    const res = await t.app.request('/api/auth/me', { headers: { cookie: saved } });
    assert.equal((await json(res)).user, null);
  });

  it('blocks cross-site and non-JSON writes', async () => {
    const form = await t.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE },
      body: 'email=a&password=b',
    });
    assert.equal(form.status, 415);
    const evil = await browser(t.app).post('/api/auth/login', { email: 'ann@example.com', password: 'correct horse' }, { origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
  });

  it('changes the password and logs out other devices', async () => {
    const phone = browser(t.app);
    const laptop = browser(t.app);
    await phone.post('/api/auth/signup', { email: 'pw@example.com', password: 'first password' });
    await laptop.post('/api/auth/login', { email: 'pw@example.com', password: 'first password' });
    assert.equal((await laptop.post('/api/auth/password', { currentPassword: 'nope', newPassword: 'second password' })).status, 401);
    assert.equal((await laptop.post('/api/auth/password', { currentPassword: 'first password', newPassword: 'second password' })).status, 200);
    assert.equal((await laptop.get('/api/auth/me')).body.user.email, 'pw@example.com');
    assert.equal((await phone.get('/api/auth/me')).body.user, null);
    assert.equal((await browser(t.app).post('/api/auth/login', { email: 'pw@example.com', password: 'second password' })).status, 200);
  });
});

describe('membership', () => {
  const b = () => member;
  let member: ReturnType<typeof browser>;
  let userId: string;

  it('keeps the data locked before paying', async () => {
    member = browser(t.app);
    await member.post('/api/auth/signup', { email: 'pay@example.com', password: 'pay password' });
    [{ id: userId }] = (await t.sql`SELECT id FROM users WHERE email = 'pay@example.com'`) as unknown as { id: string }[];
    assert.equal((await browser(t.app).get('/api/trades')).status, 401);
    assert.equal((await b().get('/api/trades')).status, 402);
  });

  it('starts Stripe Checkout with the right price and customer', async () => {
    const r = await b().post('/api/billing/checkout', { plan: 'monthly' });
    assert.equal(r.status, 200);
    assert.match(r.body.url, /^https:\/\/checkout\.stripe\.com\//);
    const call = t.fake.checkoutCalls.at(-1)!;
    assert.equal(call.mode, 'subscription');
    assert.equal(call.line_items![0]!.price, 'price_monthly');
    assert.equal(call.client_reference_id, userId);
    assert.equal(call.customer, 'cus_1');
    const [u] = await t.sql`SELECT stripe_customer_id FROM users WHERE id = ${userId}`;
    assert.equal(u!.stripe_customer_id, 'cus_1');
    // Second attempt reuses the same customer.
    await b().post('/api/billing/checkout', { plan: 'yearly' });
    assert.equal(t.fake.checkoutCalls.at(-1)!.customer, 'cus_1');
    assert.equal(t.fake.checkoutCalls.at(-1)!.line_items![0]!.price, 'price_yearly');
    assert.equal((await browser(t.app).post('/api/billing/checkout', { plan: 'yearly' })).status, 401);
  });

  it('rejects webhooks with a bad signature', async () => {
    const res = await t.app.request('/api/stripe/webhook', { method: 'POST', body: '{}', headers: { 'stripe-signature': 't=1,v1=bad' } });
    assert.equal(res.status, 400);
  });

  it('unlocks the data after a completed checkout', async () => {
    t.fake.subscriptions.set('sub_1', subscription('sub_1', 'cus_1', { price: 'price_monthly', periodEnd: inDays(30) }));
    const res = await t.sendEvent('evt_1', 'checkout.session.completed', {
      id: 'cs_test_1',
      object: 'checkout.session',
      mode: 'subscription',
      customer: 'cus_1',
      subscription: 'sub_1',
      client_reference_id: userId,
    });
    assert.equal(res.status, 200);
    const me = (await b().get('/api/auth/me')).body;
    assert.equal(me.hasAccess, true);
    assert.equal(me.subscription.status, 'active');
    assert.equal(me.subscription.plan, 'monthly');
    assert.equal((await b().get('/api/trades')).status, 200);
    // Already a member: no second checkout.
    assert.equal((await b().post('/api/billing/checkout', { plan: 'yearly' })).status, 409);
    assert.match((await b().post('/api/billing/portal')).body.url, /billing\.stripe\.com/);
  });

  it('ignores a repeated event', async () => {
    const again = await t.sendEvent('evt_1', 'checkout.session.completed', { id: 'cs_test_1', object: 'checkout.session', mode: 'subscription' });
    assert.equal((await json(again)).duplicate, true);
  });

  it('saves payments to the account', async () => {
    t.fake.invoices.set('in_1', {
      id: 'in_1',
      object: 'invoice',
      customer: 'cus_1',
      status: 'paid',
      amount_due: 5200,
      amount_paid: 5200,
      currency: 'usd',
      number: 'ITP-0001',
      hosted_invoice_url: 'https://invoice.stripe.com/i/in_1',
      invoice_pdf: 'https://pay.stripe.com/invoice/in_1/pdf',
      period_end: inDays(0),
      created: inDays(0),
      parent: { type: 'subscription_details', quote_details: null, subscription_details: { subscription: 'sub_1', metadata: {} } },
    } as unknown as Stripe.Invoice);
    assert.equal((await t.sendEvent('evt_2', 'invoice.paid', { id: 'in_1', object: 'invoice' })).status, 200);
    const { payments } = (await b().get('/api/billing/payments')).body;
    assert.equal(payments.length, 1);
    assert.equal(payments[0].amountPaid, 5200);
    assert.equal(payments[0].number, 'ITP-0001');
    assert.equal(payments[0].status, 'paid');
  });

  it('locks the data again when the subscription ends or lapses', async () => {
    t.fake.subscriptions.set('sub_1', subscription('sub_1', 'cus_1', { status: 'past_due', price: 'price_monthly' }));
    await t.sendEvent('evt_3', 'customer.subscription.updated', { id: 'sub_1', object: 'subscription' });
    assert.equal((await b().get('/api/auth/me')).body.hasAccess, false);
    assert.equal((await b().get('/api/trades')).status, 402);

    t.fake.subscriptions.set('sub_1', subscription('sub_1', 'cus_1', { price: 'price_monthly' }));
    await t.sendEvent('evt_4', 'customer.subscription.updated', { id: 'sub_1', object: 'subscription' });
    assert.equal((await b().get('/api/auth/me')).body.hasAccess, true);

    t.fake.subscriptions.set('sub_1', subscription('sub_1', 'cus_1', { status: 'canceled', price: 'price_monthly' }));
    await t.sendEvent('evt_5', 'customer.subscription.deleted', { id: 'sub_1', object: 'subscription' });
    const me = (await b().get('/api/auth/me')).body;
    assert.equal(me.hasAccess, false);
    assert.equal(me.subscription.status, 'canceled');

    // An "active" subscription whose paid period is over does not count.
    t.fake.subscriptions.set('sub_1', subscription('sub_1', 'cus_1', { periodEnd: inDays(-1) }));
    await t.sendEvent('evt_6', 'customer.subscription.updated', { id: 'sub_1', object: 'subscription' });
    assert.equal((await b().get('/api/auth/me')).body.hasAccess, false);
  });

  it('links a subscription by metadata when the customer is unknown', async () => {
    const other = browser(t.app);
    await other.post('/api/auth/signup', { email: 'meta@example.com', password: 'meta password' });
    const [{ id }] = (await t.sql`SELECT id FROM users WHERE email = 'meta@example.com'`) as unknown as { id: string }[];
    t.fake.subscriptions.set('sub_2', subscription('sub_2', 'cus_99', { userId: id }));
    await t.sendEvent('evt_7', 'customer.subscription.created', { id: 'sub_2', object: 'subscription' });
    assert.equal((await other.get('/api/auth/me')).body.hasAccess, true);
    assert.equal((await other.get('/api/auth/me')).body.subscription.plan, 'yearly');
  });
});

describe('trade feed', () => {
  it('needs the provider token', async () => {
    assert.equal((await provider([{ name: 'X', ticker: 'Y' }], 'wrong')).status, 401);
    const res = await t.app.request('/api/trades', { method: 'POST', body: '[]', headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 401);
  });

  it('stores trades once and reports rejects', async () => {
    const trades = [
      { name: 'Nancy Pelosi', ticker: 'nvda', type: 'Buy', amount: '$1M–$5M', trade_date: '2026-11-20', filing_date: '2026-12-01', category: 'politician' },
      { Person: 'Warren Buffett', Symbol: 'AAPL', Side: 'Sell', Size: { min: 1000, max: 5000 }, 'Filing Date': '2026-12-02', tracker: 'billionaire' },
      { name: 'No Ticker' },
    ];
    const first = await json(await provider({ trades }));
    assert.deepEqual([first.received, first.stored, first.duplicates], [3, 2, 0]);
    assert.deepEqual(first.rejected, [{ index: 2, error: 'missing ticker' }]);
    const again = await json(await provider(trades));
    assert.deepEqual([again.stored, again.duplicates], [0, 2]);
    assert.equal((await provider({ nothing: true })).status, 422);
    const bad = await t.app.request('/api/trades', { method: 'POST', body: 'not json', headers: { authorization: `Bearer ${TRADES_SECRET}` } });
    assert.equal(bad.status, 400);
  });

  it('serves trades to members, newest filing first, with filters', async () => {
    const m = browser(t.app);
    await m.post('/api/auth/login', { email: 'meta@example.com', password: 'meta password' });
    const all = (await m.get('/api/trades')).body;
    assert.equal(all.total, 2);
    assert.deepEqual(all.trades.map((x: { ticker: string }) => x.ticker), ['AAPL', 'NVDA']);
    assert.equal(all.trades[0].size, '1000–5000');
    assert.equal(all.trades[0].raw, undefined, 'members do not get the raw provider payload');
    assert.equal((await m.get('/api/trades?ticker=nvda')).body.trades[0].name, 'Nancy Pelosi');
    assert.equal((await m.get('/api/trades?q=buff')).body.total, 1);
    assert.equal((await m.get('/api/trades?category=politic')).body.total, 1);
    assert.equal((await m.get('/api/trades?q=aap')).body.total, 1, 'q also matches tickers');
    assert.equal((await m.get('/api/trades?q=%25')).body.total, 0, 'LIKE wildcards are escaped');

    const check = await t.app.request('/api/trades?limit=1', { headers: { authorization: `Bearer ${TRADES_SECRET}` } });
    const body = await json(check);
    assert.equal(body.trades.length, 1);
    assert.ok(body.trades[0].raw, 'the provider sees what it sent');
  });
});

describe('members api', () => {
  const ask = (token?: string) => t.app.request('/api/members/emails', token ? { headers: { authorization: `Bearer ${token}` } } : {});

  it('needs its own token, not the trade token or a member login', async () => {
    assert.equal((await ask()).status, 401);
    assert.equal((await ask('wrong')).status, 401);
    assert.equal((await ask(TRADES_SECRET)).status, 401, 'the trade webhook token cannot read emails');
    const m = browser(t.app);
    await m.post('/api/auth/login', { email: 'meta@example.com', password: 'meta password' });
    assert.equal((await m.get('/api/members/emails')).status, 401, 'a logged-in member cannot read emails');
  });

  it('lists only people with an active membership', async () => {
    const res = await ask(MEMBERS_SECRET);
    assert.equal(res.status, 200);
    const body = await json(res);
    // pay@example.com's subscription has ended (earlier test); meta@example.com is a member.
    assert.deepEqual(body.emails, ['meta@example.com']);
    assert.equal(body.total, 1);
    assert.equal(body.members[0].email, 'meta@example.com');
    assert.ok(body.members[0].paidUntil);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const viaApiKey = await t.app.request('/api/members/emails', { headers: { 'x-api-key': MEMBERS_SECRET } });
    assert.equal(viaApiKey.status, 200);
  });

  it('is off when no secret is set, and rejects weak or reused secrets', async () => {
    const off = createApp({ ...t.deps, config: { ...t.deps.config, membersApiSecret: '' } });
    assert.equal((await off.request('/api/members/emails', { headers: { authorization: 'Bearer ' } })).status, 503);
    const base = { STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'wh', STRIPE_PRICE_YEARLY: 'p1', STRIPE_PRICE_MONTHLY: 'p2', TRADES_WEBHOOK_SECRET: TRADES_SECRET };
    assert.deepEqual(missingSettings(loadConfig(base)), []);
    assert.deepEqual(missingSettings(loadConfig({ ...base, MEMBERS_API_SECRET: 'short' })), ['MEMBERS_API_SECRET (min 24 characters)']);
    assert.deepEqual(missingSettings(loadConfig({ ...base, MEMBERS_API_SECRET: TRADES_SECRET })), ['MEMBERS_API_SECRET (must differ from TRADES_WEBHOOK_SECRET)']);
  });
});

describe('misc', () => {
  it('health and 404', async () => {
    assert.equal((await t.app.request('/api/health')).status, 200);
    const nf = await t.app.request('/api/nope');
    assert.equal(nf.status, 404);
    assert.equal(nf.headers.get('cache-control'), 'no-store');
    assert.equal(nf.headers.get('x-content-type-options'), 'nosniff');
  });
});
