// Crypto payments through NOWPayments: invoice, signed notifications, access, extensions, and the guards.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadConfig, missingSettings } from '../src/config.ts';
import { signIpn, sortDeep, validIpnSignature } from '../src/lib/nowpayments.ts';
import { browser, setup } from './helpers.ts';

const API_KEY = 'np-test-key';
const IPN_SECRET = 'np-ipn-secret-0123456789';
const IPN_URL = 'https://api.example.com/api/nowpayments/ipn';
const DAY = 86_400_000;

// A fake NOWPayments: invoices are recorded, payments are whatever the test put in `payments`.
const invoices: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
const payments = new Map<string, Record<string, unknown>>();
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  if (headers['x-api-key'] !== API_KEY) return Response.json({ message: 'Invalid api key' }, { status: 403 });
  if (url === 'https://np.test/v1/invoice' && init?.method === 'POST') {
    const body = JSON.parse(String(init.body));
    invoices.push({ headers, body });
    const id = 5000 + invoices.length;
    return Response.json({ id, order_id: body.order_id, invoice_url: `https://nowpayments.io/payment/?iid=${id}` });
  }
  const m = url.match(/^https:\/\/np\.test\/v1\/payment\/(\d+)$/);
  if (m && payments.has(m[1]!)) return Response.json(payments.get(m[1]!));
  return Response.json({ message: 'not found' }, { status: 404 });
}) as typeof fetch;

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup(
    { NOWPAYMENTS_API_KEY: API_KEY, NOWPAYMENTS_IPN_SECRET: IPN_SECRET, NOWPAYMENTS_IPN_URL: IPN_URL, NOWPAYMENTS_BASE_URL: 'https://np.test' },
    { fetch: fakeFetch },
  );
});
after(async () => {
  await t?.close();
});

function ipn(body: Record<string, unknown>, secret = IPN_SECRET) {
  return t.app.request('/api/nowpayments/ipn', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nowpayments-sig': signIpn(body, secret) },
    body: JSON.stringify(body),
  });
}

/** Signs up, starts a crypto payment, and returns the browser and the order id NOWPayments was given. */
async function startOrder(email: string, plan: 'yearly' | 'monthly' = 'yearly', b = browser(t.app)) {
  if (!b.cookie) assert.equal((await b.post('/api/auth/signup', { email, password: 'correct horse battery' })).status, 201);
  const r = await b.post('/api/billing/crypto', { plan });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.url, /^https:\/\/nowpayments\.io\/payment\/\?iid=\d+$/);
  return { b, orderId: String(invoices.at(-1)!.body.order_id) };
}

let nextPayment = 9_000_000;
/** NOWPayments now has this payment; a correctly signed notification about it is sent. */
async function pay(orderId: string, status: string, extra: Record<string, unknown> = {}) {
  const id = String(++nextPayment);
  const p = { payment_id: Number(id), payment_status: status, order_id: orderId, price_amount: 495, price_currency: 'usd', pay_amount: 0.0051, actually_paid: 0.0051, pay_currency: 'btc', ...extra };
  payments.set(id, p);
  const res = await ipn(p);
  return { id, res };
}

describe('crypto payments (NOWPayments)', () => {
  it('signs notifications the way NOWPayments does: keys sorted all the way down', () => {
    assert.deepEqual(JSON.stringify(sortDeep({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 'x' } })), '{"a":{"c":"x","d":[{"y":2,"z":1}]},"b":1}');
    const body = { payment_status: 'finished', payment_id: 1, order_id: 'x' };
    assert.equal(validIpnSignature(body, signIpn(body, IPN_SECRET), IPN_SECRET), true);
    assert.equal(validIpnSignature({ ...body, payment_id: 2 }, signIpn(body, IPN_SECRET), IPN_SECRET), false);
    assert.equal(validIpnSignature(body, signIpn(body, 'other-secret'), IPN_SECRET), false);
    assert.equal(validIpnSignature(body, undefined, IPN_SECRET), false);
  });

  it('needs the IPN secret and address once an API key is set', () => {
    assert.deepEqual(missingSettings(loadConfig({ NOWPAYMENTS_API_KEY: 'k' })).filter((m) => m.startsWith('NOWPAYMENTS')), [
      'NOWPAYMENTS_IPN_SECRET (needed when NOWPAYMENTS_API_KEY is set)',
      'NOWPAYMENTS_IPN_URL (needed when NOWPAYMENTS_API_KEY is set)',
    ]);
    assert.ok(missingSettings(loadConfig({ NOWPAYMENTS_API_KEY: 'k', NOWPAYMENTS_IPN_SECRET: 's', NOWPAYMENTS_IPN_URL: 'http://x.com/ipn' })).some((m) => m.startsWith('NOWPAYMENTS_IPN_URL')));
    assert.ok(missingSettings(loadConfig({ CRYPTO_PRICE_YEARLY_USD: 'abc' })).some((m) => m.startsWith('CRYPTO_PRICE_YEARLY_USD')));
    assert.equal(missingSettings(loadConfig({})).some((m) => m.startsWith('NOWPAYMENTS')), false);
  });

  it('only logged-in users from the website can start a payment', async () => {
    assert.equal((await browser(t.app).post('/api/billing/crypto', { plan: 'yearly' })).status, 401);
    const b = browser(t.app);
    await b.post('/api/auth/signup', { email: 'other-site@example.com', password: 'correct horse battery' });
    assert.equal((await b.post('/api/billing/crypto', { plan: 'yearly' }, { origin: 'https://evil.example' })).status, 403);
  });

  it('opens a NOWPayments invoice for the plan price, with our order id and notification address', async () => {
    const { b, orderId } = await startOrder('ivy@example.com');
    assert.deepEqual((await b.get('/api/billing/options')).body, { card: true, crypto: { prices: { yearly: 495, monthly: 52 } } });
    const inv = invoices.at(-1)!;
    assert.equal(inv.headers['x-api-key'], API_KEY);
    assert.equal(inv.body.price_amount, 495);
    assert.equal(inv.body.price_currency, 'usd');
    assert.equal(inv.body.ipn_callback_url, IPN_URL);
    assert.match(String(inv.body.success_url), /\/checkout\?done=1&plan=yearly&crypto=1$/);
    const [row] = await t.sql`SELECT plan, price_usd, invoice_id, status FROM crypto_orders WHERE id = ${orderId}`;
    assert.deepEqual({ ...row, price_usd: Number(row!.price_usd) }, { plan: 'yearly', price_usd: 495, invoice_id: String(5000 + invoices.length), status: 'created' });

    await startOrder('ivy-monthly@example.com', 'monthly');
    assert.equal(invoices.at(-1)!.body.price_amount, 52);
  });

  it('rejects notifications with a bad signature, and acts only on what NOWPayments says when asked', async () => {
    const { b, orderId } = await startOrder('kai@example.com');
    const forged = { payment_id: 123, payment_status: 'finished', order_id: orderId, price_amount: 495, price_currency: 'usd' };
    assert.equal((await ipn(forged, 'wrong-secret')).status, 400);
    const noSig = await t.app.request('/api/nowpayments/ipn', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(forged) });
    assert.equal(noSig.status, 400);

    // Signed, but NOWPayments itself still has the payment waiting: no access.
    payments.set('777', { ...forged, payment_id: 777, payment_status: 'waiting' });
    assert.equal((await ipn({ ...forged, payment_id: 777 })).status, 200);
    assert.equal((await b.get('/api/auth/me')).body.hasAccess, false);
    assert.equal((await t.sql`SELECT status FROM crypto_orders WHERE id = ${orderId}`)[0]!.status, 'waiting');
  });

  it('grants one year when the payment finishes, once, however often NOWPayments repeats it', async () => {
    const { b, orderId } = await startOrder('lee@example.com');
    for (const s of ['waiting', 'confirming', 'confirmed', 'sending']) {
      assert.equal((await pay(orderId, s)).res.status, 200);
      assert.equal((await b.get('/api/auth/me')).body.hasAccess, false, s);
    }
    const { id } = await pay(orderId, 'finished');
    const me = (await b.get('/api/auth/me')).body;
    assert.equal(me.hasAccess, true);
    assert.equal(me.subscription.provider, 'crypto');
    assert.equal(me.subscription.plan, 'yearly');
    assert.equal(me.subscription.cancelAtPeriodEnd, true);
    const left = Date.parse(me.subscription.currentPeriodEnd) - Date.now();
    assert.ok(left > 364 * DAY && left < 367 * DAY, `period ${left / DAY} days`);

    // The same notification again (NOWPayments retries): nothing more is granted.
    assert.equal((await ipn(payments.get(id)!)).status, 200);
    assert.equal((await t.sql`SELECT count(*)::int AS n FROM subscriptions WHERE provider = 'crypto' AND user_id = (SELECT id FROM users WHERE email = 'lee@example.com')`)[0]!.n, 1);

    const pay1 = (await b.get('/api/billing/payments')).body.payments;
    assert.equal(pay1.length, 1);
    assert.equal(pay1[0].provider, 'crypto');
    assert.equal(pay1[0].status, 'paid');
    assert.equal(pay1[0].amountPaid, 49500);
    assert.match(pay1[0].number, /^CRYPTO-[0-9A-F]{8}$/);
    assert.equal((await t.sql`SELECT 1 FROM newsletter_subscribers WHERE email = 'lee@example.com'`).length, 1);
  });

  it('paying again while crypto access runs adds the new period after it', async () => {
    const { b, orderId } = await startOrder('mo@example.com');
    await pay(orderId, 'finished');
    const firstEnd = Date.parse((await b.get('/api/auth/me')).body.subscription.currentPeriodEnd);
    const second = await startOrder('mo@example.com', 'monthly', b);
    await pay(second.orderId, 'finished', { price_amount: 52 });
    const me = (await b.get('/api/auth/me')).body;
    const added = Date.parse(me.subscription.currentPeriodEnd) - firstEnd;
    assert.ok(added >= 28 * DAY && added <= 31 * DAY + 3_600_000, `added ${added / DAY} days`);
    assert.equal(me.subscription.plan, 'monthly');
    assert.equal((await b.get('/api/billing/payments')).body.payments.length, 2);
  });

  it('does not grant access for a payment that does not match the order', async () => {
    const { b, orderId } = await startOrder('nia@example.com');
    await pay(orderId, 'finished', { price_amount: 5 });
    assert.equal((await b.get('/api/auth/me')).body.hasAccess, false);
    await pay(orderId, 'finished', { price_currency: 'eur' });
    assert.equal((await b.get('/api/auth/me')).body.hasAccess, false);
    // Payments for orders we never made are ignored.
    assert.equal((await pay('not-an-order', 'finished')).res.status, 200);
    assert.equal((await pay('00000000-0000-4000-8000-000000000000', 'finished')).res.status, 200);
  });

  it('does not sell crypto access to someone with an active card membership', async () => {
    const b = browser(t.app);
    await b.post('/api/auth/signup', { email: 'card@example.com', password: 'correct horse battery' });
    await t.sql`
      INSERT INTO subscriptions (id, user_id, status, plan, current_period_end)
      SELECT 'sub_card_1', id, 'active', 'monthly', now() + interval '10 days' FROM users WHERE email = 'card@example.com'`;
    const r = await b.post('/api/billing/crypto', { plan: 'yearly' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'already_member');
  });

  it('says so when NOWPayments cannot open the page', async () => {
    const broken = await setup(
      { NOWPAYMENTS_API_KEY: 'wrong-key', NOWPAYMENTS_IPN_SECRET: IPN_SECRET, NOWPAYMENTS_IPN_URL: IPN_URL, NOWPAYMENTS_BASE_URL: 'https://np.test' },
      { fetch: fakeFetch },
    );
    try {
      const b = browser(broken.app);
      await b.post('/api/auth/signup', { email: 'x@example.com', password: 'correct horse battery' });
      const r = await b.post('/api/billing/crypto', { plan: 'yearly' });
      assert.equal(r.status, 502);
      assert.equal((await broken.sql`SELECT status FROM crypto_orders`)[0]!.status, 'invoice_failed');
    } finally {
      await broken.close();
    }
    const off = await setup();
    try {
      const b = browser(off.app);
      await b.post('/api/auth/signup', { email: 'y@example.com', password: 'correct horse battery' });
      assert.equal((await b.post('/api/billing/crypto', { plan: 'yearly' })).status, 503);
      assert.deepEqual((await b.get('/api/billing/options')).body, { card: true, crypto: null });
      assert.equal((await off.app.request('/api/nowpayments/ipn', { method: 'POST', body: '{}' })).status, 503);
    } finally {
      await off.close();
    }
  });

  it('in test mode (sandbox) offers crypto only to CRYPTO_TEST_EMAILS, and to nobody without it', async () => {
    const SANDBOX = 'https://api-sandbox.nowpayments.io';
    assert.equal(loadConfig({ NOWPAYMENTS_BASE_URL: SANDBOX }).nowpayments.sandbox, true);
    assert.equal(loadConfig({}).nowpayments.sandbox, false);
    // Same fake NOWPayments, reached at the sandbox address.
    const sandboxFetch = ((input: string | URL | Request, init?: RequestInit) =>
      fakeFetch(String(input).replace(SANDBOX, 'https://np.test'), init)) as typeof fetch;
    const env = { NOWPAYMENTS_API_KEY: API_KEY, NOWPAYMENTS_IPN_SECRET: IPN_SECRET, NOWPAYMENTS_IPN_URL: IPN_URL, NOWPAYMENTS_BASE_URL: SANDBOX };

    const gated = await setup({ ...env, CRYPTO_TEST_EMAILS: 'Tester@example.com, other@example.com' }, { fetch: sandboxFetch });
    try {
      const stranger = browser(gated.app);
      await stranger.post('/api/auth/signup', { email: 'stranger@example.com', password: 'correct horse battery' });
      assert.equal((await stranger.get('/api/billing/options')).body.crypto, null);
      assert.equal((await stranger.post('/api/billing/crypto', { plan: 'monthly' })).status, 503);
      const tester = browser(gated.app);
      await tester.post('/api/auth/signup', { email: 'tester@example.com', password: 'correct horse battery' });
      assert.deepEqual((await tester.get('/api/billing/options')).body.crypto, { prices: { yearly: 495, monthly: 52 } });
      assert.equal((await tester.post('/api/billing/crypto', { plan: 'monthly' })).status, 200);
    } finally {
      await gated.close();
    }

    const closed = await setup(env, { fetch: sandboxFetch });
    try {
      const b = browser(closed.app);
      await b.post('/api/auth/signup', { email: 'anyone@example.com', password: 'correct horse battery' });
      assert.equal((await b.get('/api/billing/options')).body.crypto, null);
      assert.equal((await b.post('/api/billing/crypto', { plan: 'yearly' })).status, 503);
    } finally {
      await closed.close();
    }

    const everyone = await setup({ ...env, CRYPTO_TEST_EMAILS: '*' }, { fetch: sandboxFetch });
    try {
      const b = browser(everyone.app);
      await b.post('/api/auth/signup', { email: 'anyone@example.com', password: 'correct horse battery' });
      assert.notEqual((await b.get('/api/billing/options')).body.crypto, null);
      assert.equal((await b.post('/api/billing/crypto', { plan: 'yearly' })).status, 200);
    } finally {
      await everyone.close();
    }
  });
});
