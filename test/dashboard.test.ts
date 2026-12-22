import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { cleanSettings, hitRate, yearReturn } from '../src/lib/dashboard.ts';
import { browser, setup, TRADES_SECRET } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(async () => {
  await t?.close();
});

let n = 0;
async function member() {
  const b = browser(t.app);
  const email = `dash${++n}@example.com`;
  assert.equal((await b.post('/api/auth/signup', { email, password: 'correct horse' })).status, 201);
  const [u] = await t.sql`SELECT id FROM users WHERE email = ${email}`;
  await t.sql`INSERT INTO subscriptions (id, user_id, status, plan, current_period_end)
              VALUES (${'sub_dash_' + n}, ${u!.id}, 'active', 'yearly', now() + interval '30 days')`;
  return b;
}

const sendProfile = (body: unknown) =>
  t.app.request('/api/profiles', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TRADES_SECRET}` },
    body: JSON.stringify(body),
  });

describe('dashboard settings', () => {
  it('keeps only valid values', () => {
    const s = cleanSettings({
      people: ['Nancy Pelosi', 'Nancy Pelosi', '<b>x</b>', 7],
      stocks: ['nvda', 'NVDA', 'bad ticker!', 'BRK.B'],
      holdings: [
        { ticker: 'nvda', qty: 10, entry: 120.5, date: '2026-01-02' },
        { ticker: 'NVDA', qty: 1, entry: 1 },
        { ticker: 'AAPL', qty: -1, entry: 5 },
        { ticker: 'MSFT', qty: '2', entry: '400', date: 'yesterday' },
      ],
      level: 'loud',
      tourDone: true,
      seenAt: 'not a date',
    });
    assert.deepEqual(s.people, ['Nancy Pelosi', 'b x /b']);
    assert.deepEqual(s.stocks, ['NVDA', 'BRK.B']);
    assert.deepEqual(s.holdings, [
      { ticker: 'NVDA', qty: 10, entry: 120.5, date: '2026-01-02' },
      { ticker: 'MSFT', qty: 2, entry: 400, date: '' },
    ]);
    assert.equal(s.level, 'all');
    assert.equal(s.tourDone, true);
    assert.equal(s.seenAt, '');
  });

  it('saves per account, changes only the keys sent, and needs a login', async () => {
    assert.equal((await browser(t.app).get('/api/dashboard/settings')).status, 401);
    const a = await member();
    const first = await a.get('/api/dashboard/settings');
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.settings.people, []);
    assert.equal((await a.post('/api/dashboard/settings', { settings: { people: ['Ken Griffin'], level: 'follow' } })).status, 200);
    const saved = await a.post('/api/dashboard/settings', { settings: { stocks: ['tsla'] } });
    assert.deepEqual(saved.body.settings.people, ['Ken Griffin']);
    assert.deepEqual(saved.body.settings.stocks, ['TSLA']);
    assert.equal(saved.body.settings.level, 'follow');
    // Another account sees its own
    const b = await member();
    assert.deepEqual((await b.get('/api/dashboard/settings')).body.settings.people, []);
    // Other websites can't change them
    assert.equal((await a.post('/api/dashboard/settings', { settings: { people: [] } }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await a.post('/api/dashboard/settings', {})).status, 400);
  });
});

describe('dashboard board and news', () => {
  it('works out the 12-month return and hit rate from the profile data', () => {
    const perf = [
      { date: '2025-01-01', portfolio: 100, sp500: 100 },
      { date: '2025-06-30', portfolio: 105, sp500: 104 },
      { date: '2025-12-31', portfolio: 120, sp500: 110 },
    ];
    assert.deepEqual(yearReturn(perf), { ret: 20, sp500: 10, from: '2025-01-01', to: '2025-12-31' });
    assert.equal(yearReturn(perf.slice(1)), null, 'half a year is not a 12-month return');
    assert.deepEqual(hitRate([{ returnPct: 5 }, { returnPct: -2 }, { returnPct: 1 }, { returnPct: 0 }]), { rate: 50, count: 4 });
    assert.equal(hitRate([{ returnPct: 5 }]), null);
  });

  it('is for members only', async () => {
    assert.equal((await sendProfile({ slug: 'jane-trader', name: 'Jane Trader', category: 'hedge fund',
      performance: [{ date: '2025-01-01', portfolio: 1 }, { date: '2026-01-01', portfolio: 1.5 }],
      news: [{ id: 'n1', date: '2026-01-02', source: 'Wire', title: 'Jane Trader adds to a bet', url: 'https://example.com/a' }] })).status, 200);
    const visitor = browser(t.app);
    await visitor.post('/api/auth/signup', { email: 'visitor-dash@example.com', password: 'correct horse' });
    assert.equal((await visitor.get('/api/dashboard/board')).status, 402);
    assert.equal((await visitor.get('/api/dashboard/news')).status, 402);

    const m = await member();
    const board = await m.get('/api/dashboard/board');
    assert.equal(board.status, 200);
    const jane = board.body.board.find((r: { slug: string }) => r.slug === 'jane-trader');
    assert.equal(jane.ret12, 50);
    const news = await m.get('/api/dashboard/news?people=jane-trader,../etc');
    assert.equal(news.status, 200);
    assert.deepEqual(news.body.news.map((x: { title: string }) => x.title), ['Jane Trader adds to a bet']);
  });
});
