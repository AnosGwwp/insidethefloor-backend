// Correcting and deleting trades, and profiles with more trades than fit on one page.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { browser, setup, TRADES_SECRET } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(async () => {
  await t?.close();
});

const auth = { authorization: `Bearer ${TRADES_SECRET}` };
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) => {
  const r = await t.app.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: (await r.json()) as any };
};
const feed = async (q = '') => (await call('GET', `/api/trades?limit=200${q}`)).body;

describe('correcting trades', () => {
  it('replaces a trade sent again with its id and new values', async () => {
    const trade = { id: 'prov-1', name: 'Split Test', ticker: 'NVDA', action: 'buy', shares: '100', trade_date: '2024-06-01', filing_date: '2024-06-20' };
    assert.equal((await call('POST', '/api/trades', [trade])).body.stored, 1);

    const fixed = await call('POST', '/api/trades', [{ ...trade, shares: '1000' }]);
    assert.deepEqual([fixed.body.stored, fixed.body.updated, fixed.body.duplicates], [0, 1, 0]);
    const rows = (await feed('&q=split')).trades;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].size, '1000');
    assert.equal(rows[0].raw.shares, '1000');

    const again = await call('POST', '/api/trades', [{ ...trade, shares: '1000' }]);
    assert.deepEqual([again.body.stored, again.body.updated, again.body.duplicates], [0, 0, 1]);
  });

  it('deletes by the provider id, by our id, or by the trade as it was sent', async () => {
    const a = { id: 'prov-del-a', name: 'Delete Test', ticker: 'AAPL', action: 'sell', size: '50', trade_date: '2024-01-02' };
    const b = { name: 'Delete Test', ticker: 'MSFT', action: 'buy', size: '10', trade_date: '2024-01-03' }; // sent without an id
    const c = { id: 'prov-del-c', name: 'Delete Test', ticker: 'AMZN', action: 'buy', size: '5', trade_date: '2024-01-04' };
    assert.equal((await call('POST', '/api/trades', [a, b, c])).body.stored, 3);
    const ourIdOfC = (await feed('&q=delete+test')).trades.find((r: any) => r.ticker === 'AMZN').id;

    const r = await call('POST', '/api/trades/delete', { ids: ['prov-del-a', 'nope'], trades: [b] });
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted, 2);
    assert.deepEqual(r.body.notFound, ['nope']);
    assert.equal((await call('DELETE', `/api/trades/${ourIdOfC}`)).body.deleted, 1);
    assert.equal((await feed('&q=delete+test')).total, 0);

    assert.equal((await call('DELETE', '/api/trades/prov-del-a')).status, 404);
    assert.equal((await call('POST', '/api/trades/delete', { ids: ['x'] }, {})).status, 401);
    assert.equal((await call('DELETE', '/api/trades/x', undefined, {})).status, 401);
    assert.equal((await call('POST', '/api/trades/delete', {})).status, 400);
  });
});

describe('profiles with many trades', () => {
  it('counts every trade and lets members page through all of them', async () => {
    await call('POST', '/api/profiles', { name: 'Big Fund', category: 'hedge fund' });
    // 1,200 trades, one a day back from 2026-11-30; every 4th is a sale
    const day = (i: number) => new Date(Date.UTC(2026, 10, 30) - i * 86_400_000).toISOString().slice(0, 10);
    const all = Array.from({ length: 1200 }, (_, i) => ({
      id: `big-${i}`,
      name: 'Big Fund',
      ticker: i % 3 ? 'AAPL' : 'MSFT',
      action: i % 4 ? 'buy' : 'sell',
      size: '1',
      trade_date: day(i),
      filing_date: day(i - 10),
    }));
    for (let i = 0; i < all.length; i += 600) assert.equal((await call('POST', '/api/trades', all.slice(i, i + 600))).body.stored, 600);

    const visitor = (await browser(t.app).get('/api/profiles/big-fund')).body;
    assert.deepEqual(visitor.profile.tradeCounts, { all: 1200, buy: 900, sell: 300, gift: 0, other: 0 });
    assert.equal(visitor.profile.tradesSince, day(1199));
    const inYear = all.filter((x) => x.trade_date.startsWith('2026'));
    const yearStat = visitor.profile.stats.find((s: any) => s.k === 'TRADES IN 2026');
    assert.equal(yearStat.v, String(inYear.length));
    assert.equal(visitor.profile.stats.find((s: any) => s.k === 'LAST FILING').sub, '2026 · MSFT');
    assert.equal(visitor.member, null);
    assert.equal((await browser(t.app).get('/api/profiles/big-fund/trades?offset=500')).status, 401);

    const m = (await call('GET', '/api/profiles/big-fund')).body.member;
    assert.equal(m.trades.length, 500);
    assert.equal(m.tradesTotal, 1200);
    assert.equal(m.trades[0].tradeDate, day(0));

    const p2 = (await call('GET', '/api/profiles/big-fund/trades?offset=500')).body;
    assert.equal(p2.trades.length, 500);
    assert.equal(p2.trades[0].tradeDate, day(500));
    assert.equal(p2.next, 1000);
    const p3 = (await call('GET', '/api/profiles/big-fund/trades?offset=1000')).body;
    assert.equal(p3.trades.length, 200);
    assert.equal(p3.trades.at(-1).tradeDate, day(1199));
    assert.equal(p3.next, null);
  });
});
