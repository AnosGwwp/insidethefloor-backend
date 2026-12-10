import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractItems, isoDate, normalize, sameSecret, tokenFrom } from '../src/lib/trades.ts';

describe('trade parsing', () => {
  it('turns common date formats into YYYY-MM-DD', () => {
    assert.equal(isoDate('2026-12-01'), '2026-12-01');
    assert.equal(isoDate('2026-12-01T23:30:00Z'), '2026-12-01');
    assert.equal(isoDate('12/01/2026'), '2026-12-01');
    assert.equal(isoDate('Dec 1, 2026'), '2026-12-01');
    assert.equal(isoDate('1796083200'), '2026-12-01');
    assert.equal(isoDate('sometime in Q3'), 'sometime in Q3');
    assert.equal(isoDate(''), '');
  });

  it('finds the trades in different payload shapes', () => {
    assert.equal(extractItems([{}, {}]).length, 2);
    assert.equal(extractItems({ data: [{}, {}, {}] }).length, 3);
    assert.equal(extractItems({ trade: { name: 'x' } }).length, 1);
    assert.equal(extractItems({ name: 'x' }).length, 1);
    assert.equal(extractItems('nope').length, 0);
  });

  it('maps field names and gives the same trade the same id', () => {
    const a = normalize({ Representative: 'Nancy Pelosi', Symbol: 'nvda', Transaction: 'Purchase', 'Filed At': '12/01/2026' });
    const b = normalize({ name: 'Nancy Pelosi', ticker: 'NVDA', action: 'Purchase', filing_date: '2026-12-01' });
    assert.ok(!('error' in a) && !('error' in b));
    assert.equal(a.ticker, 'NVDA');
    assert.equal(a.filingDate, '2026-12-01');
    assert.equal(a.id, b.id);
    assert.deepEqual(normalize({ ticker: 'X' }), { error: 'missing name' });
  });

  it('reads the provider token from the usual places', () => {
    assert.equal(tokenFrom(new Headers({ authorization: 'Bearer abc' })), 'abc');
    assert.equal(tokenFrom(new Headers({ 'x-webhook-secret': 'abc' })), 'abc');
    assert.equal(tokenFrom(new Headers({ 'x-api-key': 'abc' })), 'abc');
    assert.equal(sameSecret('abc', 'abc'), true);
    assert.equal(sameSecret('abd', 'abc'), false);
    assert.equal(sameSecret('', ''), false);
  });
});
