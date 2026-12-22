import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type Stripe from 'stripe';
import { readFileSync } from 'node:fs';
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
    assert.equal(call.success_url, `${SITE}/checkout?done=1&plan=monthly`);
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
    // The membership includes the monthly newsletter.
    assert.equal((await t.sql`SELECT 1 FROM newsletter_subscribers WHERE email = 'pay@example.com'`).length, 1);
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

describe('profiles', () => {
  const example = JSON.parse(readFileSync(new URL('../examples/profile-nancy-pelosi.json', import.meta.url), 'utf8'));
  const send = (body: unknown, token = TRADES_SECRET) =>
    t.app.request('/api/profiles', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  it('needs the provider token to add or change profiles', async () => {
    assert.equal((await send(example, 'wrong')).status, 401);
    const m = browser(t.app);
    await m.post('/api/auth/login', { email: 'meta@example.com', password: 'meta password' });
    assert.equal((await m.post('/api/profiles', example)).status, 401, 'a member cannot write profiles');
    assert.equal((await send({ trades: [] })).status, 422, 'no name or slug');
  });

  it('stores a profile and shows visitors only the free part', async () => {
    const res = await send(example);
    assert.equal(res.status, 200);
    assert.deepEqual((await json(res)).created, ['nancy-pelosi']);

    const v = (await browser(t.app).get('/api/profiles/nancy-pelosi')).body;
    assert.equal(v.access, 'visitor');
    assert.equal(v.member, null);
    const p = v.profile;
    assert.equal(p.name, 'Nancy Pelosi');
    assert.equal(p.possessive, 'her');
    assert.deepEqual(p.tags.map((x: { text: string }) => x.text), ['Democrat · House · CA-11', 'Leaves Congress Jan 2027']);
    assert.equal(p.holdingCount, 15);
    assert.equal(p.topHolding.ticker, 'NVDA');
    assert.equal(p.topShare, 49);
    assert.deepEqual(p.tradeCounts, { all: 14, buy: 11, sell: 2, gift: 1, other: 0 });
    assert.equal(p.freeTrades.length, 2);
    assert.equal(p.freeTrades[0].signal, undefined, 'signals are for members');
    assert.equal(p.freePosition.ticker, 'NVDA');
    assert.equal(p.positionCount, 8);
    assert.equal(p.stats[0].v, '$248.9M');
    assert.equal(p.performance[0].portfolio, 1);
    assert.equal(p.performance.at(-1).label, 'Nov 2026');
    assert.equal(p.news[0].take, undefined, 'takes are for members');
    assert.equal(p.readTitle, 'From AI chips to AI power');
    const text = JSON.stringify(v);
    for (const secret of ['AVGO', 'contrarian bet', 'pullback on BE', 'Followers who chase'])
      assert.ok(!text.includes(secret), `visitors must not get "${secret}"`);

    const list = (await browser(t.app).get('/api/profiles')).body.profiles;
    assert.deepEqual(list.map((x: { slug: string }) => x.slug), ['nancy-pelosi']);
  });

  it('gives members (and the provider) the locked part', async () => {
    const lapsed = browser(t.app);
    await lapsed.post('/api/auth/login', { email: 'pay@example.com', password: 'pay password' });
    assert.equal((await lapsed.get('/api/profiles/nancy-pelosi')).body.access, 'visitor', 'an ended membership sees the free part');

    const m = browser(t.app);
    await m.post('/api/auth/login', { email: 'meta@example.com', password: 'meta password' });
    const res = await m.get('/api/profiles/nancy-pelosi');
    assert.equal(res.body.access, 'member');
    assert.equal(res.body.member.holdings.length, 15);
    assert.equal(res.body.member.trades.length, 14);
    assert.equal(res.body.member.trades[0].signal, 'Wait');
    assert.equal(res.body.member.signal.label, 'Follow');
    assert.equal(res.body.member.takes['be-jump'].slice(0, 7), 'The pop');
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const asProvider = await t.app.request('/api/profiles/nancy-pelosi', { headers: { authorization: `Bearer ${TRADES_SECRET}` } });
    assert.equal((await json(asProvider)).access, 'member');
  });

  it('updates only the sections that are sent', async () => {
    const res = await send({
      slug: 'nancy-pelosi',
      portfolio: [
        { symbol: 'aapl', name: 'Apple', marketValue: 300 },
        { symbol: 'MSFT', name: 'Microsoft', marketValue: 100 },
      ],
    });
    assert.deepEqual((await json(res)).updated, ['nancy-pelosi']);
    const p = (await browser(t.app).get('/api/profiles/nancy-pelosi')).body.profile;
    assert.equal(p.holdingCount, 2);
    assert.deepEqual(p.topHolding, { ticker: 'AAPL', company: 'Apple', weight: 75 }, 'weights worked out from the values');
    assert.equal(p.tradeCounts.all, 14, 'trades untouched');
    assert.equal(p.bio.slice(0, 15), 'Former Speaker ');

    const unknown = await send({ slug: 'nobody-yet', holdings: [] });
    assert.equal(unknown.status, 422, 'a new politician needs a name');
  });

  it('accepts several politicians, odd field names, and falls back to the trade feed', async () => {
    const res = await send({
      politicians: [
        {
          politician: 'Dan Crenshaw',
          gender: 'male',
          party: 'Republican',
          transactions: [{ symbol: 'MSFT', asset: 'Microsoft', transaction_type: 'Sale (Partial)', range: '$1K–$15K', transaction_date: '03/02/2026', disclosure_date: '2026-03-20' }],
          headlines: [{ headline: 'Bad link', link: 'javascript:alert(1)' }, { headline: 'Good link', link: 'https://example.com/a', comment: 'Our take' }],
        },
        { name: 'Ro Khanna' },
        'not an object',
      ],
    });
    const body = await json(res);
    assert.deepEqual(body.created, ['dan-crenshaw', 'ro-khanna']);
    assert.equal(body.rejected[0].index, 2);

    const dan = (await browser(t.app).get('/api/profiles/dan-crenshaw')).body.profile;
    assert.equal(dan.possessive, 'his');
    assert.deepEqual(dan.freeTrades[0], { tradeDate: '2026-03-02', filedDate: '2026-03-20', ticker: 'MSFT', company: 'Microsoft', kind: 'sell', description: 'Sale (Partial)', amount: '$1K–$15K' });
    assert.equal(dan.latestMove.title, 'Sold Microsoft');
    assert.deepEqual(dan.news.map((n: { title: string }) => n.title), ['Good link'], 'only http(s) links are kept');

    // Ro Khanna has no trade list of his own: trades sent to the feed under his name are used.
    await provider([{ name: 'Ro Khanna', ticker: 'NVDA', action: 'Purchase', size: '$15K–$50K', trade_date: '2026-04-01', filing_date: '2026-04-20' }]);
    const ro = (await browser(t.app).get('/api/profiles/ro-khanna')).body.profile;
    assert.equal(ro.tradeCounts.all, 1);
    assert.equal(ro.freeTrades[0].kind, 'buy');
    assert.equal(ro.possessive, 'their');
  });

  it('has profiles for billionaires and funds too, found by their other names', async () => {
    const body = await json(
      await send({
        profiles: [
          { name: 'Warren Buffett', category: 'Billionaire', pronouns: 'he', firm: 'Berkshire Hathaway', role: 'Chairman', net_worth: 140e9 },
          { name: 'Citadel', type: 'Hedge Fund', aliases: ['Ken Griffin'], role: 'Ken Griffin, founder', aum: { value: 6.5e11, source: '13F', as_of: '2026-09-30' } },
          { name: 'ARK Invest', tracker: 'investment funds', aka: 'Cathie Wood; ARK Investment Management', location: 'St. Petersburg, FL' },
          { name: 'Odd One', category: 'space pirates' },
        ],
      }),
    );
    assert.deepEqual(body.created, ['warren-buffett', 'citadel', 'ark-invest', 'odd-one']);
    assert.match(body.warnings.find((w: { slug: string }) => w.slug === 'odd-one').warning, /not recognised/);

    const buffett = (await browser(t.app).get('/api/profiles/warren-buffett')).body.profile;
    assert.equal(buffett.category, 'billionaire');
    assert.equal(buffett.shortName, 'Buffett');
    assert.equal(buffett.possessive, 'his');
    assert.equal(buffett.tags[0].text, 'Berkshire Hathaway · Chairman');
    assert.deepEqual([buffett.stats[0].k, buffett.stats[0].v], ['EST. NET WORTH', '$140B']);

    // An alias finds the profile (the reply has the real slug), and feed trades under the alias count as its trades.
    await provider([{ name: 'Ken Griffin', ticker: 'NVDA', action: 'Purchase', size: '$50M', trade_date: '2026-09-15', filing_date: '2026-11-14', category: 'Hedge fund' }]);
    const citadel = (await browser(t.app).get('/api/profiles/ken-griffin')).body.profile;
    assert.equal(citadel.slug, 'citadel');
    assert.equal(citadel.category, 'hedge-fund');
    assert.equal(citadel.shortName, 'Citadel');
    assert.deepEqual([citadel.stats[0].k, citadel.stats[0].v], ['PORTFOLIO VALUE', '$650B']);
    assert.equal(citadel.tradeCounts.all, 1);
    assert.equal((await browser(t.app).get('/api/profiles/cathie-wood')).body.profile.slug, 'ark-invest');
    assert.equal((await browser(t.app).get('/api/profiles/ark-invest')).body.profile.shortName, 'ARK');

    // An update without a category keeps it; an unrecognised one left the default.
    await send({ slug: 'citadel', bio: 'Multi-strategy hedge fund.' });
    const list = (await browser(t.app).get('/api/profiles')).body.profiles;
    const bySlug = Object.fromEntries(list.map((p: { slug: string }) => [p.slug, p]));
    assert.equal(bySlug.citadel.category, 'hedge-fund');
    assert.equal(bySlug['odd-one'].category, 'politician');
    assert.equal(bySlug['nancy-pelosi'].category, 'politician');
    assert.equal(bySlug['nancy-pelosi'].subtitle, 'Democrat · House · CA-11');
    assert.deepEqual(bySlug['ark-invest'].aliases, ['Cathie Wood', 'ARK Investment Management']);

    const funds = (await browser(t.app).get('/api/profiles?category=hedge%20funds')).body.profiles;
    assert.deepEqual(funds.map((p: { slug: string }) => p.slug), ['citadel']);
    assert.equal((await browser(t.app).get('/api/profiles?category=pirates')).status, 400);
    for (const slug of ['warren-buffett', 'citadel', 'ark-invest', 'odd-one'])
      await t.app.request(`/api/profiles/${slug}`, { method: 'DELETE', headers: { authorization: `Bearer ${TRADES_SECRET}` } });
  });

  it('keeps a history of changes to holdings and trades', async () => {
    const name = 'Hist Tester';
    const nvda = { tradeDate: '2026-01-05', filedDate: '2026-01-20', ticker: 'NVDA', type: 'buy', amount: '$1K–$15K', description: 'Shares' };
    const first = { name, holdings: [{ ticker: 'NVDA', weight: 60 }, { ticker: 'AAPL', weight: 40 }], trades: [nvda] };
    let body = await json(await send(first));
    assert.deepEqual(body.changes, [
      { slug: 'hist-tester', section: 'holdings', added: 2, removed: 0, changed: 0 },
      { slug: 'hist-tester', section: 'trades', added: 1, removed: 0, changed: 0 },
    ]);
    body = await json(await send(first));
    assert.deepEqual(body.changes, [], 'the same data again is not a change');
    body = await json(await send({ slug: 'hist-tester', bio: 'Only the bio' }));
    assert.deepEqual(body.changes, [], 'other sections are not tracked');

    // NVDA up, AAPL sold out, MSFT new; the NVDA trade's filing date corrected and a new trade.
    const aapl = { tradeDate: '2026-02-01', filedDate: '2026-02-10', ticker: 'AAPL', type: 'sell', amount: '$15K–$50K', description: 'Shares' };
    body = await json(
      await send({ slug: 'hist-tester', holdings: [{ ticker: 'NVDA', weight: 70 }, { ticker: 'MSFT', weight: 30 }], trades: [{ ...nvda, filedDate: '2026-01-21' }, aapl] }),
    );
    assert.deepEqual(body.changes, [
      { slug: 'hist-tester', section: 'holdings', added: 1, removed: 1, changed: 1 },
      { slug: 'hist-tester', section: 'trades', added: 1, removed: 0, changed: 1 },
    ]);

    // Only members and the provider can read it.
    const path = '/api/profiles/hist-tester/history';
    assert.equal((await browser(t.app).get(path)).status, 401);
    const lapsed = browser(t.app);
    await lapsed.post('/api/auth/login', { email: 'pay@example.com', password: 'pay password' });
    assert.equal((await lapsed.get(path)).status, 402);
    const m = browser(t.app);
    await m.post('/api/auth/login', { email: 'meta@example.com', password: 'meta password' });

    const all = (await m.get(path)).body;
    assert.deepEqual(all.changes.map((x: { section: string }) => x.section), ['trades', 'holdings', 'trades', 'holdings'], 'newest first');
    assert.equal(all.next, null);
    const h = all.changes[1];
    assert.deepEqual(h.counts, { added: 1, removed: 1, changed: 1 });
    assert.equal(h.added[0].ticker, 'MSFT');
    assert.equal(h.removed[0].ticker, 'AAPL');
    assert.deepEqual([h.changed[0].before.weight, h.changed[0].after.weight], [60, 70]);
    assert.equal(h.snapshot, undefined, 'the list has no snapshots');
    const tr = all.changes[0];
    assert.equal(tr.added[0].ticker, 'AAPL');
    assert.deepEqual([tr.changed[0].before.filedDate, tr.changed[0].after.filedDate], ['2026-01-20', '2026-01-21']);

    const holdingsOnly = (await m.get(`${path}?section=holdings`)).body.changes;
    assert.deepEqual(holdingsOnly.map((x: { id: number }) => x.id), [h.id, all.changes[3].id]);
    assert.equal((await m.get(`${path}?section=bio`)).status, 400);

    const page1 = (await m.get(`${path}?limit=1`)).body;
    assert.equal(page1.changes.length, 1);
    const page2 = (await m.get(`${path}?limit=1&before=${page1.next}`)).body;
    assert.equal(page2.changes[0].id, h.id);

    // One change in full: the holdings as they were then.
    const one = await t.app.request(`${path}/${h.id}`, { headers: { authorization: `Bearer ${TRADES_SECRET}` } });
    const full = (await json(one)).change;
    assert.deepEqual(full.snapshot.map((x: { ticker: string; weight: number }) => [x.ticker, x.weight]), [['NVDA', 70], ['MSFT', 30]]);
    assert.equal((await m.get(`${path}/${tr.id}`)).body.change.snapshot, null, 'no snapshot for trades');
    assert.equal((await m.get(`/api/profiles/nancy-pelosi/history/${h.id}`)).status, 404, 'a change from another politician');
    assert.equal((await m.get('/api/profiles/nobody-here/history')).status, 404);

    // Deleting the profile keeps the history.
    await t.app.request('/api/profiles/hist-tester', { method: 'DELETE', headers: { authorization: `Bearer ${TRADES_SECRET}` } });
    assert.equal((await m.get(path)).body.changes.length, 4);
  });

  it('removes a profile, and rejects bad slugs', async () => {
    assert.equal((await t.app.request('/api/profiles/ro-khanna', { method: 'DELETE' })).status, 401);
    const del = await t.app.request('/api/profiles/ro-khanna', { method: 'DELETE', headers: { authorization: `Bearer ${TRADES_SECRET}` } });
    assert.equal(del.status, 200);
    assert.equal((await browser(t.app).get('/api/profiles/ro-khanna')).status, 404);
    for (const bad of ['..%2F..%2Fpackage', 'Nancy-Pelosi', 'a.b'])
      assert.equal((await browser(t.app).get(`/api/profiles/${bad}`)).status, 404, bad);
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
