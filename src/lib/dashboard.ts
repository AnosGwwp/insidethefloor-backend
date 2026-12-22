// The member dashboard: the settings each member keeps (follows, portfolio, alert choices) and the leaderboard,
// worked out from the profiles' own data (performance history and open positions).

export type Holding = { ticker: string; qty: number; entry: number; date: string };
export type Settings = {
  /** Names of the people and funds they follow, as the trade feed and profiles write them */
  people: string[];
  /** Tickers they follow */
  stocks: string[];
  /** Stocks they own (My Portfolio) */
  holdings: Holding[];
  /** Which new trades count in the bell: every one, only who and what they follow, or only trades over $1M */
  level: 'all' | 'follow' | 'big';
  /** Count every trade in a stock they own, whatever the level */
  ownAlerts: boolean;
  /** The welcome tour was finished or skipped */
  tourDone: boolean;
  /** The Telegram card on Home was closed */
  tgHidden: boolean;
  /** When they last opened the dashboard (ISO time), for "new since your last visit" */
  seenAt: string;
};

export const DEFAULT_SETTINGS: Settings = {
  people: [],
  stocks: [],
  holdings: [],
  level: 'all',
  ownAlerts: true,
  tourDone: false,
  tgHidden: false,
  seenAt: '',
};

const LIMITS = { people: 300, stocks: 300, holdings: 200 };
const TICKER = /^[A-Z0-9][A-Z0-9.\-]{0,11}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const cleanText = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const unique = (xs: string[]) => [...new Set(xs.filter(Boolean))];
const positive = (v: unknown, max: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= max ? n : null;
};

/** Keeps only what is valid; anything else falls back to the current value (or the default). */
export function cleanSettings(raw: unknown, current: Settings = DEFAULT_SETTINGS): Settings {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: Settings = { ...DEFAULT_SETTINGS, ...current };
  if (Array.isArray(r.people)) out.people = unique(r.people.map((p) => cleanText(p, 100))).slice(0, LIMITS.people);
  if (Array.isArray(r.stocks))
    out.stocks = unique(r.stocks.map((t) => cleanText(t, 12).toUpperCase()).filter((t) => TICKER.test(t))).slice(0, LIMITS.stocks);
  if (Array.isArray(r.holdings)) {
    const seen = new Set<string>();
    out.holdings = [];
    for (const h of r.holdings) {
      if (!h || typeof h !== 'object') continue;
      const x = h as Record<string, unknown>;
      const ticker = cleanText(x.ticker, 12).toUpperCase();
      const qty = positive(x.qty, 1e12);
      const entry = positive(x.entry, 1e9);
      const date = typeof x.date === 'string' && ISO_DAY.test(x.date) ? x.date : '';
      if (!TICKER.test(ticker) || qty === null || entry === null || seen.has(ticker)) continue;
      seen.add(ticker);
      out.holdings.push({ ticker, qty, entry, date });
      if (out.holdings.length >= LIMITS.holdings) break;
    }
  }
  if (r.level === 'all' || r.level === 'follow' || r.level === 'big') out.level = r.level;
  for (const k of ['ownAlerts', 'tourDone', 'tgHidden'] as const) if (typeof r[k] === 'boolean') out[k] = r[k] as boolean;
  if (typeof r.seenAt === 'string' && r.seenAt.length <= 40 && Number.isFinite(Date.parse(r.seenAt))) out.seenAt = new Date(r.seenAt).toISOString();
  return out;
}

type Point = { date?: unknown; portfolio?: unknown; sp500?: unknown };
const DAY = 86_400_000;

/**
 * The 12-month return of a profile's portfolio from its performance history: the newest point against the point
 * about a year before it. null when the history does not reach back about a year.
 */
export function yearReturn(perf: unknown): { ret: number; sp500: number | null; from: string; to: string } | null {
  if (!Array.isArray(perf)) return null;
  const pts = (perf as Point[])
    .filter((p) => typeof p?.date === 'string' && ISO_DAY.test(p.date) && typeof p.portfolio === 'number' && p.portfolio > 0)
    .map((p) => ({ date: p.date as string, t: Date.parse(p.date as string), v: p.portfolio as number, sp: typeof p.sp500 === 'number' && p.sp500 > 0 ? p.sp500 : null }))
    .sort((a, b) => a.t - b.t);
  const last = pts.at(-1);
  if (!last || pts.length < 2) return null;
  const target = last.t - 365 * DAY;
  // The point closest to a year before; it must be within 31 days of that.
  let base = pts[0]!;
  for (const p of pts) if (Math.abs(p.t - target) < Math.abs(base.t - target)) base = p;
  if (Math.abs(base.t - target) > 31 * DAY || base === last) return null;
  const r = (a: number, b: number) => Math.round((a / b - 1) * 1000) / 10;
  return { ret: r(last.v, base.v), sp500: last.sp && base.sp ? r(last.sp, base.sp) : null, from: base.date, to: last.date };
}

/** Share of open positions that are up (percent); null with fewer than 3 positions. */
export function hitRate(positions: unknown): { rate: number; count: number } | null {
  if (!Array.isArray(positions)) return null;
  const rs = positions.map((p) => (p && typeof p === 'object' ? (p as { returnPct?: unknown }).returnPct : null)).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  if (rs.length < 3) return null;
  return { rate: Math.round((rs.filter((x) => x > 0).length / rs.length) * 100), count: rs.length };
}
