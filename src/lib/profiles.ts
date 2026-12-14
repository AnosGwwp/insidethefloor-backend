// Profiles of everyone we track (politicians, billionaires, hedge funds, investment funds): turns what the
// data provider sends into clean data, and builds the two views the website shows: the free part (anyone)
// and the locked part (members only).
//
// The provider's field names are not fixed, so common spellings are accepted (as for trades).
// Each POST only changes the sections it contains; everything else stays as it was.
import { createHash } from 'node:crypto';
import { isoDate } from './trades.ts';

export type Kind = 'buy' | 'sell' | 'gift' | 'other';
export type Holding = { ticker: string; company: string; weight: number };
export type ProfileTrade = {
  tradeDate: string;
  filedDate: string;
  ticker: string;
  company: string;
  kind: Kind;
  description: string;
  amount: string;
  signal: string;
};
export type Position = { ticker: string; company: string; entry: string; returnPct: number };
export type PerfPoint = { date: string; label: string; portfolio: number; nasdaq100?: number; sp500?: number };
export type News = { id: string; date: string; source: string; title: string; url: string; take: string };

/** Which tracker a profile belongs to; also the website address: /politicians/…, /billionaires/…, /hedge-funds/…, /investment-funds/… */
export const CATEGORIES = ['politician', 'billionaire', 'hedge-fund', 'investment-fund'] as const;
export type Category = (typeof CATEGORIES)[number];

/** "Hedge Fund", "13F investment fund", "Congress" … → a category, or null if it can't be told. */
export function categoryOf(v: string): Category | null {
  const s = v.toLowerCase();
  if (/hedge/.test(s)) return 'hedge-fund';
  if (/billion/.test(s)) return 'billionaire';
  if (/politic|congress|senat|represent|house|govern|white ?house|executive|cabinet/.test(s)) return 'politician';
  if (/invest|fund|endow|asset|sovereign|etf|venture|pension|family office|institution/.test(s)) return 'investment-fund';
  return null;
}

type Money = { value: string; source: string; asOf: string };

/** What is stored per profile (only the sections the provider has sent so far). The category is a column. */
export type ProfileData = {
  slug: string;
  name: string;
  /** Short form for headings such as "Get Pelosi alerts" / "Citadel in the news" */
  shortName?: string;
  /** Other names the person or fund appears under in filings and the trade feed, e.g. a fund's manager */
  aliases?: string[];
  aliasKeys?: string[];
  pronouns?: 'she' | 'he' | 'they' | 'it';
  // Politicians
  party?: string;
  chamber?: string;
  district?: string;
  // Billionaires and funds
  firm?: string;
  role?: string;
  location?: string;
  status?: string;
  bio?: string;
  netWorth?: Money;
  /** Reported portfolio value or assets under management (13F) */
  portfolioValue?: Money;
  holdings?: Holding[];
  trades?: ProfileTrade[];
  positions?: Position[];
  performance?: PerfPoint[];
  signal?: { label: string; note: string };
  read?: { title: string; body: string };
  latestMove?: { title: string; body: string };
  news?: News[];
};

const LIMITS = { holdings: 500, trades: 2000, positions: 500, performance: 2000, news: 100 };

// ---------- reading the provider's payload ----------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const flat = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The first present value among the aliases (keys compared without case, spaces, dashes or underscores). */
function get(o: Obj, aliases: readonly string[]): unknown {
  const byKey = new Map(Object.entries(o).map(([k, v]) => [flat(k), v]));
  for (const a of aliases) {
    const v = byKey.get(flat(a));
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}
const has = (o: Obj, aliases: readonly string[]) => {
  const keys = new Set(Object.keys(o).map(flat));
  return aliases.some((a) => keys.has(flat(a)));
};
function str(v: unknown, max = 300): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') {
    const first = Object.values(v as Obj).find((x) => typeof x === 'string' || typeof x === 'number');
    return first === undefined ? '' : String(first).trim().slice(0, max);
  }
  return String(v).replace(/\s+/g, ' ').trim().slice(0, max);
}
/** 47, "47", "+47%", "-41 %", "$1,234.5" → number; anything else → NaN */
export function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  const s = v.replace(/[$,%\s+]/g, '').replace(/[−–]/g, '-');
  return s === '' ? NaN : Number(s);
}
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const slugify = (s: string) =>
  s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[’']/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);

export function kindOf(v: string): Kind {
  const s = v.toLowerCase();
  if (/^(p|b)$|buy|bought|purchase|acqui/.test(s)) return 'buy';
  if (/^s$|sell|sold|sale|dispos/.test(s)) return 'sell';
  if (/gift|donat/.test(s)) return 'gift';
  return 'other';
}

const CURRENCY: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', CNY: '¥', INR: '₹', CAD: 'C$', AUD: 'A$', HKD: 'HK$', SGD: 'S$' };

/** 248900000 → "$248.9M"; with currency "EUR" → "€248.9M"; other codes are written out: "SEK 1.2B". */
function money(n: number, currency = 'USD'): string {
  const code = currency.toUpperCase();
  const sym = CURRENCY[code] ?? (/^[A-Z]{3}$/.test(code) ? `${code} ` : '$');
  const a = Math.abs(n);
  const f = (x: number, u: string) => `${sym}${(Math.round(x * 10) / 10).toString()}${u}`;
  return a >= 1e9 ? f(n / 1e9, 'B') : a >= 1e6 ? f(n / 1e6, 'M') : a >= 1e3 ? f(n / 1e3, 'K') : `${sym}${Math.round(n)}`;
}

const ticker = (v: unknown) => str(v, 12).toUpperCase().replace(/[^A-Z0-9.\-]/g, '');

function safeUrl(v: unknown): string {
  const s = str(v, 1000);
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
  } catch {
    return '';
  }
}

type Parsed = { data: Partial<ProfileData> & { slug: string }; category: Category | null; warnings: string[] } | { error: string };

/** A money figure sent as a number, "$1.2B", or { value, source, asOf }. */
function moneyField(v: unknown): Money | null {
  const o = isObj(v) ? v : { value: v };
  const n = num(get(o, ['value', 'amount', 'estimate', 'usd']));
  const currency = str(get(o, ['currency', 'ccy']), 3) || 'USD';
  const value = Number.isFinite(n) ? money(n, currency) : str(get(o, ['value', 'amount', 'estimate', 'usd']), 30);
  return value ? { value, source: str(get(o, ['source']), 60), asOf: isoDate(str(get(o, ['as_of', 'date', 'updated', 'period']), 40)) } : null;
}

/** One person or fund from the payload → the sections it contains, cleaned up. */
export function parseProfile(raw: unknown): Parsed {
  if (!isObj(raw)) return { error: 'not an object' };
  const warnings: string[] = [];
  const name = str(
    get(raw, ['name', 'full_name', 'politician', 'person', 'member', 'representative', 'senator', 'billionaire', 'investor', 'fund_name', 'manager_name', 'entity', 'filer']),
    120,
  );
  const slug = slugify(str(get(raw, ['slug']), 80) || name);
  if (!slug) return { error: 'needs a name (or slug)' };
  const d: Partial<ProfileData> & { slug: string } = { slug };
  if (name) d.name = name;

  let category: Category | null = null;
  const catText = str(get(raw, ['category', 'tracker', 'group', 'type', 'kind', 'investor_type']), 60);
  if (catText) {
    category = categoryOf(catText);
    if (!category) warnings.push(`category "${catText}" not recognised (use politician, billionaire, hedge fund or investment fund)`);
  }

  const pron = str(get(raw, ['pronouns', 'gender', 'sex'])).toLowerCase();
  if (pron)
    d.pronouns = /^(she|her|f|female|woman)/.test(pron)
      ? 'she'
      : /^(he|him|his|m|male|man)/.test(pron)
        ? 'he'
        : /^(it|its|n\/?a|none|entity|org)/.test(pron)
          ? 'it'
          : 'they';
  for (const [key, aliases, max] of [
    ['shortName', ['short_name', 'shortname', 'display_name', 'nickname'], 40],
    ['party', ['party'], 60],
    ['chamber', ['chamber', 'body', 'branch', 'house'], 60],
    ['district', ['district', 'state', 'seat', 'constituency'], 60],
    ['firm', ['firm', 'fund', 'company', 'organization', 'organisation', 'affiliation', 'employer', 'manager_firm'], 80],
    ['role', ['role', 'title', 'position', 'job_title'], 80],
    ['location', ['location', 'country', 'city', 'headquarters', 'hq'], 60],
    ['status', ['status', 'note', 'term_status'], 60],
  ] as const) {
    if (has(raw, aliases)) d[key] = str(get(raw, aliases), max);
  }
  if (has(raw, ['bio', 'description', 'about', 'summary'])) d.bio = str(get(raw, ['bio', 'description', 'about', 'summary']), 1000);

  const aliasesRaw = get(raw, ['aliases', 'alias', 'aka', 'also_known_as', 'other_names']);
  if (aliasesRaw !== undefined) {
    const names = (Array.isArray(aliasesRaw) ? aliasesRaw : String(aliasesRaw).split(/[,;|]/))
      .map((a) => str(a, 120))
      .filter(Boolean)
      .slice(0, 20);
    d.aliases = names;
    d.aliasKeys = [...new Set(names.map(slugify).filter((k) => k && k !== slug))];
  }

  const nw = get(raw, ['net_worth', 'networth', 'estimated_net_worth']);
  if (nw !== undefined) {
    const m = moneyField(nw);
    if (m) d.netWorth = m;
  }
  const pv = get(raw, ['portfolio_value', 'aum', 'assets_under_management', '13f_value', 'reported_value', 'market_value']);
  // The whole portfolio as a number, when sent alongside: holdings sent as values are then a share of it.
  const pvAmount = pv === undefined ? NaN : num(isObj(pv) ? get(pv, ['value', 'amount', 'estimate', 'usd']) : pv);
  if (pv !== undefined) {
    const m = moneyField(pv);
    if (m) d.portfolioValue = m;
  }

  const holdingsRaw = get(raw, ['holdings', 'portfolio', 'assets']);
  if (holdingsRaw !== undefined) {
    const items = list(isObj(holdingsRaw) ? get(holdingsRaw, ['holdings', 'items', 'data']) : holdingsRaw).slice(0, LIMITS.holdings);
    const rows = items.filter(isObj).map((h) => ({
      ticker: ticker(get(h, ['ticker', 'symbol', 'stock'])),
      company: str(get(h, ['company', 'company_name', 'name', 'asset', 'asset_name', 'issuer']), 80),
      weight: num(get(h, ['weight', 'percent', 'pct', 'percentage', 'allocation', 'share'])),
      value: num(get(h, ['value', 'market_value', 'amount', 'usd'])),
    }));
    const withTicker = rows.filter((h) => h.ticker || h.company);
    if (withTicker.length < items.length) warnings.push(`${items.length - withTicker.length} holdings without a ticker or company were skipped`);
    // No weights sent? Work them out from the values: as a share of the whole portfolio when its value
    // came with them (so a top-10 list stays a top-10 list), otherwise as a share of what was sent.
    if (withTicker.length && withTicker.every((h) => !Number.isFinite(h.weight))) {
      const sent = withTicker.reduce((a, h) => a + (Number.isFinite(h.value) && h.value > 0 ? h.value : 0), 0);
      const total = Number.isFinite(pvAmount) && pvAmount >= sent ? pvAmount : sent;
      for (const h of withTicker) h.weight = total > 0 && Number.isFinite(h.value) ? (h.value / total) * 100 : NaN;
    }
    d.holdings = withTicker
      .map((h) => ({ ticker: h.ticker || h.company.slice(0, 6).toUpperCase(), company: h.company || h.ticker, weight: Number.isFinite(h.weight) ? Math.max(0, Math.round(h.weight * 10) / 10) : 0 }))
      .sort((a, b) => b.weight - a.weight);
  }

  const tradesRaw = get(raw, ['trades', 'transactions', 'filings']);
  if (tradesRaw !== undefined) {
    const items = list(tradesRaw).slice(0, LIMITS.trades).filter(isObj);
    d.trades = items
      .map((t) => {
        const kindText = str(get(t, ['kind', 'type', 'action', 'transaction', 'transaction_type', 'side']), 40);
        return {
          tradeDate: isoDate(str(get(t, ['trade_date', 'transaction_date', 'traded', 'traded_on', 'date']), 40)),
          filedDate: isoDate(str(get(t, ['filed_date', 'filing_date', 'disclosure_date', 'reported', 'report_date', 'filed']), 40)),
          ticker: ticker(get(t, ['ticker', 'symbol', 'stock'])),
          company: str(get(t, ['company', 'company_name', 'asset', 'asset_name', 'issuer', 'name']), 80),
          kind: kindOf(kindText),
          description: str(get(t, ['description', 'what', 'details', 'asset_description', 'comment']), 200) || kindText,
          amount: str(get(t, ['amount', 'size', 'value', 'range', 'amount_range']), 40),
          signal: str(get(t, ['signal', 'rating', 'our_signal']), 20),
        };
      })
      .filter((t) => t.ticker || t.company)
      .map((t) => ({ ...t, ticker: t.ticker || t.company.slice(0, 6).toUpperCase(), company: t.company || t.ticker }))
      .sort((a, b) => (b.tradeDate + b.filedDate).localeCompare(a.tradeDate + a.filedDate));
  }

  const posRaw = get(raw, ['positions', 'open_positions', 'open_bets', 'bets']);
  if (posRaw !== undefined) {
    d.positions = list(posRaw)
      .slice(0, LIMITS.positions)
      .filter(isObj)
      .map((p) => ({
        ticker: ticker(get(p, ['ticker', 'symbol', 'stock'])),
        company: str(get(p, ['company', 'company_name', 'name', 'asset']), 80),
        entry: str(get(p, ['entry', 'opened', 'since', 'bought', 'entry_date']), 60),
        returnPct: num(get(p, ['return_pct', 'return', 'returns', 'gain', 'gain_pct', 'performance', 'pnl_pct'])),
      }))
      .filter((p) => (p.ticker || p.company) && Number.isFinite(p.returnPct))
      .map((p) => ({ ...p, ticker: p.ticker || p.company.slice(0, 6).toUpperCase(), company: p.company || p.ticker, returnPct: Math.round(p.returnPct * 10) / 10 }))
      .sort((a, b) => b.returnPct - a.returnPct);
  }

  const perfRaw = get(raw, ['performance', 'history', 'returns', 'chart']);
  if (perfRaw !== undefined) {
    const pts = list(perfRaw)
      .slice(0, LIMITS.performance)
      .filter(isObj)
      .map((p) => {
        const date = isoDate(str(get(p, ['date', 'as_of', 'period', 'year']), 40));
        const v = (aliases: string[]) => {
          const n = num(get(p, aliases));
          return Number.isFinite(n) && n > 0 ? n : undefined;
        };
        return {
          date: /^\d{4}$/.test(date) ? `${date}-12-31` : date,
          label: str(get(p, ['label']), 20),
          portfolio: v(['portfolio', 'value', 'politician', 'basket', 'growth']),
          nasdaq100: v(['nasdaq100', 'nasdaq', 'qqq', 'ndx']),
          sp500: v(['sp500', 's&p500', 'spy', 'spx', 'sp']),
        };
      })
      .flatMap((p): PerfPoint[] => (/^\d{4}-\d{2}-\d{2}$/.test(p.date) && p.portfolio !== undefined ? [{ ...p, portfolio: p.portfolio }] : []))
      .sort((a, b) => a.date.localeCompare(b.date));
    d.performance = pts;
  }

  const sig = get(raw, ['signal', 'our_signal', 'rating']);
  if (sig !== undefined) {
    const o = isObj(sig) ? sig : { label: sig };
    d.signal = { label: str(get(o, ['label', 'signal', 'value']), 20), note: str(get(o, ['note', 'reason', 'comment']) ?? get(raw, ['signal_note']), 160) };
  }
  const read = get(raw, ['read', 'our_read', 'analysis']);
  if (read !== undefined) {
    const o = isObj(read) ? read : { body: read };
    d.read = { title: str(get(o, ['title', 'headline']) ?? get(raw, ['read_title']), 120), body: str(get(o, ['body', 'text', 'content']), 2000) };
  }
  const lm = get(raw, ['latest_move', 'latest']);
  if (isObj(lm)) d.latestMove = { title: str(get(lm, ['title', 'headline']), 120), body: str(get(lm, ['body', 'text']), 600) };

  const newsRaw = get(raw, ['news', 'headlines', 'articles']);
  if (newsRaw !== undefined) {
    d.news = list(newsRaw)
      .slice(0, LIMITS.news)
      .filter(isObj)
      .map((n) => {
        const url = safeUrl(get(n, ['url', 'link', 'href']));
        const title = str(get(n, ['title', 'headline']), 200);
        return {
          id: str(get(n, ['id']), 60) || createHash('sha256').update(url || title).digest('hex').slice(0, 12),
          date: isoDate(str(get(n, ['date', 'published', 'published_at']), 40)),
          source: str(get(n, ['source', 'publisher', 'site']), 60),
          title,
          url,
          take: str(get(n, ['take', 'our_take', 'comment', 'note']), 600),
        };
      })
      .filter((n) => n.title && n.url)
      .sort((a, b) => b.date.localeCompare(a.date));
  }
  return { data: d, category, warnings };
}

/** Finds the profiles in a payload: an array, { profiles: [...] }, { politicians: [...] }, { funds: [...] }, { data: ... } or one object. */
export function extractProfiles(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (!isObj(body)) return [];
  for (const k of ['profiles', 'politicians', 'billionaires', 'funds', 'hedge_funds', 'investors', 'people', 'items', 'data']) {
    const v = body[k];
    if (Array.isArray(v)) return v;
    if (isObj(v) && k === 'data') return extractProfiles(v);
  }
  return [body];
}

// ---------- building what the website shows ----------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const isIso = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const monthDay = (s: string) => (isIso(s) ? `${MONTHS[Number(s.slice(5, 7)) - 1]} ${Number(s.slice(8, 10))}` : s);
const longDate = (s: string) => (isIso(s) ? `${monthDay(s)}, ${s.slice(0, 4)}` : s);

/** Trades the provider sent to the trade feed (/api/trades), used when a profile has no trade list of its own. */
export type FeedTrade = { ticker: string; action: string; size: string; trade_date: string; filing_date: string };
export const fromFeed = (rows: FeedTrade[]): ProfileTrade[] =>
  rows.map((r) => ({
    tradeDate: r.trade_date,
    filedDate: r.filing_date,
    ticker: r.ticker,
    company: r.ticker,
    kind: kindOf(r.action),
    description: r.action,
    amount: r.size,
    signal: '',
  }));

const VERB: Record<Kind, string> = { buy: 'Bought', sell: 'Sold', gift: 'Gave away', other: 'Traded' };
const POSSESSIVE = { she: 'her', he: 'his', they: 'their', it: 'its' } as const;

/** "Nancy Pelosi" → "Pelosi"; funds keep their first word: "Bridgewater Associates" → "Bridgewater". */
export function shortNameOf(name: string, category: Category): string {
  const words = name.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return name;
  const person = category === 'politician' || category === 'billionaire';
  return person ? words.filter((w) => !/^(jr|sr|ii|iii|iv)\.?$/i.test(w)).at(-1)! : words[0];
}

/** The one line under a name in lists: "Democrat · House · CA-11" or "Citadel · Founder & CEO". */
export function subtitleOf(p: Pick<ProfileData, 'party' | 'chamber' | 'district' | 'firm' | 'role' | 'location'>, category: Category): string {
  const parts = category === 'politician' ? [p.party, p.chamber, p.district] : [p.firm, p.role, p.location];
  return parts.filter(Boolean).join(' · ');
}
const free = ({ signal: _s, ...t }: ProfileTrade) => t;

/** How many trades a page sends at a time; members load older ones in pages of this size. */
export const TRADE_PAGE = 500;

/**
 * What the page says about all of a profile's trades: counts, the oldest date, the year's count, the last filing.
 * Worked out over every trade, not only the page of them that is sent (from SQL for the trade feed, see feedSummary).
 */
export type TradeSummary = {
  counts: Record<'all' | Kind, number>;
  since: string | null;
  year: { year: string; count: number; companies: number } | null;
  lastFiling: { date: string; names: string[] } | null;
};

/** The year the page reports on: this year if there are trades in it, else the year of the newest trade. */
export const statYear = (hasThisYear: boolean, newestTradeDate: string | undefined, now: Date) =>
  hasThisYear ? String(now.getUTCFullYear()) : (newestTradeDate ?? '').slice(0, 4);

export function tradeSummary(trades: ProfileTrade[], now = new Date()): TradeSummary {
  const counts = { all: trades.length, buy: 0, sell: 0, gift: 0, other: 0 };
  for (const t of trades) counts[t.kind]++;
  const thisYear = String(now.getUTCFullYear());
  const y = statYear(trades.some((t) => t.tradeDate.startsWith(thisYear)), trades[0]?.tradeDate, now);
  const inYear = trades.filter((t) => t.tradeDate.startsWith(y));
  const last = trades.map((t) => t.filedDate).filter(isIso).sort().at(-1);
  return {
    counts,
    since: trades.map((t) => t.tradeDate).filter(isIso).sort()[0] ?? null,
    year: trades.length && /^\d{4}$/.test(y) ? { year: y, count: inYear.length, companies: new Set(inYear.map((t) => t.ticker)).size } : null,
    lastFiling: last ? { date: last, names: [...new Set(trades.filter((t) => t.filedDate === last).map((t) => t.company))].slice(0, 2) } : null,
  };
}

/**
 * trades: the newest page of them (what the page lists). summary: about all of them; by default worked out from `trades`,
 * which is right when that is the whole list.
 */
export function publicView(
  p: ProfileData,
  category: Category,
  trades: ProfileTrade[],
  updatedAt: Date,
  now = new Date(),
  summary: TradeSummary = tradeSummary(trades, now),
) {
  const holdings = p.holdings ?? [];
  const positions = p.positions ?? [];
  const counts = summary.counts;

  // One money figure: a fund's portfolio value first, a person's net worth first.
  const fund = category === 'hedge-fund' || category === 'investment-fund';
  const worth = p.netWorth && { k: 'EST. NET WORTH', m: p.netWorth };
  const value = p.portfolioValue && { k: 'PORTFOLIO VALUE', m: p.portfolioValue };
  const figure = fund ? (value ?? worth) : (worth ?? value);
  const stats: { k: string; v: string; sub: string }[] = [];
  if (figure) stats.push({ k: figure.k, v: figure.m.value, sub: [figure.m.source, longDate(figure.m.asOf)].filter(Boolean).join(', ') });
  if (summary.year) stats.push({ k: `TRADES IN ${summary.year.year}`, v: String(summary.year.count), sub: `${summary.year.companies} companies` });
  if (summary.lastFiling) {
    const { date, names } = summary.lastFiling;
    stats.push({ k: 'LAST FILING', v: monthDay(date), sub: `${date.slice(0, 4)} · ${names.join(', ')}` });
  }

  const newest = trades[0];
  const latestMove =
    p.latestMove?.title
      ? p.latestMove
      : newest
        ? {
            title: `${VERB[newest.kind]} ${newest.company}`,
            body: [newest.description, newest.amount && `Reported ${newest.amount}`, newest.filedDate && `Filed ${longDate(newest.filedDate)}`]
              .filter(Boolean)
              .join('. ') + '.',
          }
        : null;

  // Growth of $1 from the first point, for the chart and the track record.
  const perf = p.performance ?? [];
  const base = perf[0];
  const rebase = (v: number | undefined, b: number | undefined) => (v && b ? Math.round((v / b) * 10000) / 10000 : undefined);
  const performance =
    perf.length >= 2 && base
      ? perf.map((x) => ({
          date: x.date,
          label: x.label || (x.date.endsWith('-12-31') ? x.date.slice(0, 4) : `${MONTHS[Number(x.date.slice(5, 7)) - 1]} ${x.date.slice(0, 4)}`),
          portfolio: rebase(x.portfolio, base.portfolio)!,
          nasdaq100: rebase(x.nasdaq100, base.nasdaq100),
          sp500: rebase(x.sp500, base.sp500),
        }))
      : [];

  const tags = [
    { text: subtitleOf(p, category), tone: 'dark' as const },
    { text: p.status ?? '', tone: 'warm' as const },
  ].filter((t) => t.text);

  return {
    slug: p.slug,
    category,
    name: p.name,
    shortName: p.shortName || shortNameOf(p.name, category),
    possessive: POSSESSIVE[p.pronouns ?? 'they'],
    tags,
    bio: p.bio ?? '',
    stats,
    latestMove,
    readTitle: p.read?.title || (p.read?.body ? 'Our read' : null),
    hasRead: !!p.read?.body,
    hasSignal: !!p.signal?.label,
    holdingCount: holdings.length,
    // How much of the portfolio the holdings sent cover (100 = all of it; a 13F top 10 is often much less).
    holdingsShare: holdings.length ? Math.round(holdings.reduce((a, h) => a + h.weight, 0) * 10) / 10 : null,
    topHolding: holdings[0] ?? null,
    topShare: holdings.length >= 3 ? Math.round(holdings.slice(0, 3).reduce((a, h) => a + h.weight, 0)) : null,
    tradeCounts: counts,
    freeTrades: trades.slice(0, 2).map(free),
    tradesSince: summary.since,
    positionCount: positions.length,
    freePosition: positions[0] ?? null,
    performance,
    news: (p.news ?? []).map(({ take: _t, ...n }) => n),
    updatedAt: updatedAt.toISOString(),
  };
}

/** trades: the newest page; total: how many there are in all, so the page can offer the older ones. */
export function memberView(p: ProfileData, trades: ProfileTrade[], total = trades.length) {
  return {
    signal: p.signal?.label ? p.signal : null,
    read: p.read?.body ?? null,
    holdings: p.holdings ?? [],
    trades,
    tradesTotal: total,
    positions: p.positions ?? [],
    takes: Object.fromEntries((p.news ?? []).filter((n) => n.take).map((n) => [n.id, n.take])),
  };
}
