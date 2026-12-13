// Partial portfolios (a 13F "top 10") and money in other currencies.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseProfile, publicView, type ProfileData } from '../src/lib/profiles.ts';

const view = (raw: object) => {
  const r = parseProfile(raw);
  assert.ok(!('error' in r));
  return publicView({ name: 'X', ...r.data } as ProfileData, r.category ?? 'hedge-fund', [], new Date());
};

describe('holdings coverage', () => {
  it('keeps real weights for a top-10 list and says how much it covers', () => {
    const v = view({ name: 'Citadel', category: 'hedge fund', holdings: [{ ticker: 'SPY', weight: 3.8 }, { ticker: 'NVDA', weight: 2.1 }, { ticker: 'MSFT', weight: 1.6 }] });
    assert.equal(v.holdingsShare, 7.5);
    assert.equal(v.topHolding!.weight, 3.8);
  });

  it('turns values into shares of the whole portfolio when its value comes along', () => {
    const v = view({
      name: 'Fund',
      category: 'hedge fund',
      portfolioValue: { value: 1_000_000_000 },
      holdings: [{ ticker: 'AAPL', value: 200_000_000 }, { ticker: 'MSFT', value: 50_000_000 }],
    });
    assert.equal(v.topHolding!.weight, 20);
    assert.equal(v.holdingsShare, 25);
  });

  it('without a portfolio value, values become shares of what was sent', () => {
    const v = view({ name: 'Fund', category: 'hedge fund', holdings: [{ ticker: 'AAPL', value: 300 }, { ticker: 'MSFT', value: 100 }] });
    assert.equal(v.topHolding!.weight, 75);
    assert.equal(v.holdingsShare, 100);
  });

  it('has no coverage figure without holdings', () => {
    assert.equal(view({ name: 'Yale', category: 'investment fund' }).holdingsShare, null);
  });
});

describe('currencies', () => {
  it('shows money in the currency it was sent in', () => {
    const exor = view({ name: 'Exor', category: 'investment fund', portfolioValue: { value: 38_500_000_000, currency: 'EUR', source: 'Annual report' } });
    assert.equal(exor.stats[0]!.v, '€38.5B');
    const sek = view({ name: 'Fund', category: 'investment fund', portfolioValue: { value: 1_200_000_000, currency: 'sek' } });
    assert.equal(sek.stats[0]!.v, 'SEK 1.2B');
    assert.equal(view({ name: 'Fund', category: 'investment fund', portfolioValue: 5_000_000 }).stats[0]!.v, '$5M');
  });
});
