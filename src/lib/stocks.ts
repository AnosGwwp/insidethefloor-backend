// The tokenized stocks the /swap page offers: xStocks on Solana that RocketX can route, with prices from CoinGecko
// and the tracked names that hold each one.
//
// Holders come only from what every visitor already sees on a public profile page (its top holding and its
// first open bet), never from the members-only holdings lists.

export type StockHolder = { name: string; slug: string; category: string };

export type Stock = {
  /** The stock's own ticker: NVDA (the token is NVDAX) */
  ticker: string;
  /** NVIDIA */
  name: string;
  /** RocketX's token, as its token list gives it, so the page can swap it straight away */
  token: { id: number | string; token_symbol: string; token_name: string; contract_address: string; token_decimals: number; icon_url?: string };
  price: number;
  /** % change over 24 hours and 7 days; null when CoinGecko has none */
  d1: number | null;
  d7: number | null;
  /** Token trading volume over 24 hours, USD */
  volume: number;
  /** Hourly prices over 7 days, thinned to about 42 points; empty when CoinGecko has none */
  spark: number[];
  holders: StockHolder[];
  holderCount: number;
};

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const https = (u: unknown) => (typeof u === 'string' && u.length < 400 && /^https:\/\/[^\s"'<>()\\]+$/.test(u) ? u : undefined);
const round = (v: number) => Number(v.toPrecision(6));
const pct = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);
const MINT = /^Xs[1-9A-HJ-NP-Za-km-z]{30,42}$/;
const TICKER = /^[A-Z0-9][A-Z0-9.]{0,11}$/;
const MAX_HOLDERS = 8;

/** "NVDAX" → "NVDA", "BRK.BX" → "BRK.B" */
export const stockTicker = (symbol: string) => {
  const s = symbol.toUpperCase();
  return s.endsWith('X') && s.length > 1 ? s.slice(0, -1) : s;
};

function thin(prices: unknown, points = 42): number[] {
  if (!Array.isArray(prices)) return [];
  const xs = prices.filter((p): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0);
  if (xs.length < 8) return [];
  const step = (xs.length - 1) / (points - 1);
  return Array.from({ length: Math.min(points, xs.length) }, (_, i) => round(xs[Math.round(i * step)] ?? xs.at(-1)!));
}

/**
 * tokens: RocketX's Solana token list (searched for "xStock"). coins: CoinGecko's /coins/markets for the xStocks
 * category. profiles: slug, name, category and the tickers shown on each public profile page.
 * Only stocks in both lists (tradable here, with a price) are kept, busiest first.
 */
export function buildStocks(tokens: unknown[], coins: unknown[], profiles: { slug: string; name: string; category: string; tickers: (string | null)[] }[]): Stock[] {
  const byCoin = new Map<string, Record<string, any>>();
  for (const t of tokens) {
    if (!isObj(t) || !t.enabled || t.is_native_token || t.buy_enabled === 0) continue;
    if (typeof t.coin_id !== 'string' || !/-xstocks?$/.test(t.coin_id)) continue;
    if (typeof t.contract_address !== 'string' || !MINT.test(t.contract_address)) continue;
    if (!byCoin.has(t.coin_id)) byCoin.set(t.coin_id, t);
  }

  const holders = new Map<string, StockHolder[]>();
  for (const p of profiles) {
    for (const tk of new Set(p.tickers.filter(Boolean).map((x) => x!.trim().toUpperCase()))) {
      const list = holders.get(tk) ?? [];
      list.push({ name: p.name, slug: p.slug, category: p.category });
      holders.set(tk, list);
    }
  }

  const out: Stock[] = [];
  const seen = new Set<string>();
  for (const c of coins) {
    if (!isObj(c) || typeof c.id !== 'string') continue;
    const t = byCoin.get(c.id);
    const price = num(c.current_price);
    if (!t || price === null || price <= 0) continue;
    const symbol = clean(t.token_symbol, 16).toUpperCase();
    const ticker = stockTicker(symbol);
    if (!TICKER.test(ticker) || seen.has(ticker)) continue;
    const decimals = num(t.token_decimals);
    if (decimals === null || decimals < 0 || decimals > 18) continue;
    seen.add(ticker);
    const name = clean(c.name, 80).replace(/\s*xStocks?$/i, '') || clean(t.token_name, 80).replace(/\s*xStocks?$/i, '') || ticker;
    const who = holders.get(ticker) ?? [];
    out.push({
      ticker,
      name,
      token: {
        id: typeof t.id === 'number' || typeof t.id === 'string' ? t.id : String(t.id),
        token_symbol: symbol,
        token_name: clean(t.token_name, 80),
        contract_address: t.contract_address,
        token_decimals: decimals,
        icon_url: https(t.icon_url) ?? https(c.image),
      },
      price: round(price),
      d1: pct(num(c.price_change_percentage_24h_in_currency) ?? num(c.price_change_percentage_24h)),
      d7: pct(num(c.price_change_percentage_7d_in_currency)),
      volume: Math.max(0, Math.round(num(c.total_volume) ?? 0)),
      spark: thin(c.sparkline_in_7d?.price),
      holders: who.slice(0, MAX_HOLDERS),
      holderCount: who.length,
    });
  }
  return out.sort((a, b) => b.volume - a.volume);
}
