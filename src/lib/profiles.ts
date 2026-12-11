// Politician profiles: turns what the data provider sends into clean data, and builds the two views the
// website shows: the free part (anyone) and the locked part (members only).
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

/** What is stored per politician (only the sections the provider has sent so far). */
export type ProfileData = {
  slug: string;
  name: string;
  pronouns?: 'she' | 'he' | 'they';
  party?: string;
  chamber?: string;
  district?: string;
  status?: string;
  bio?: string;
  netWorth?: { value: string; source: string; asOf: string };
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

function money(n: number): string {
  const a = Math.abs(n);
  const f = (x: number, u: string) => `$${(Math.round(x * 10) / 10).toString()}${u}`;
  return a >= 1e9 ? f(n / 1e9, 'B') : a >= 1e6 ? f(n / 1e6, 'M') : a >= 1e3 ? f(n / 1e3, 'K') : `$${Math.round(n)}`;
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

type Parsed = { data: Partial<ProfileData> & { slug: string }; warnings: string[] } | { error: string };

/** One politician from the payload → the sections it contains, cleaned up. */
export function parseProfile(raw: unknown): Parsed {
  if (!isObj(raw)) return { error: 'not an object' };
  const warnings: string[] = [];
  const name = str(get(raw, ['name', 'politician', 'person', 'full_name', 'member', 'representative', 'senator']), 120);
  const slug = slugify(str(get(raw, ['slug']), 80) || name);
  if (!slug) return { error: 'needs a name (or slug)' };
  const d: Partial<ProfileData> & { slug: string } = { slug };
  if (name) d.name = name;

  const pron = str(get(raw, ['pronouns', 'gender', 'sex'])).toLowerCase();
  if (pron) d.pronouns = /^(she|her|f|female|woman)/.test(pron) ? 'she' : /^(he|him|his|m|male|man)/.test(pron) ? 'he' : 'they';
  for (const [key, aliases] of [
    ['party', ['party']],
    ['chamber', ['chamber', 'body', 'branch', 'house']],
    ['district', ['district', 'state', 'seat', 'constituency']],
    ['status', ['status', 'note', 'term_status']],
  ] as const) {
    if (has(raw, aliases)) d[key] = str(get(raw, aliases), 60);
  }
  if (has(raw, ['bio', 'description', 'about', 'summary'])) d.bio = str(get(raw, ['bio', 'description', 'about', 'summary']), 1000);

  const nw = get(raw, ['net_worth', 'networth', 'estimated_net_worth']);
  if (nw !== undefined) {
    const o = isObj(nw) ? nw : { value: nw };
    const n = num(get(o, ['value', 'amount', 'estimate']));
    const value = Number.isFinite(n) ? money(n) : str(get(o, ['value', 'amount', 'estimate']), 30);
    if (value) d.netWorth = { value, source: str(get(o, ['source']), 60), asOf: isoDate(str(get(o, ['as_of', 'date', 'updated']), 40)) };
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
    // No weights sent? Work them out from the values.
    if (withTicker.length && withTicker.every((h) => !Number.isFinite(h.weight))) {
      const total = withTicker.reduce((a, h) => a + (Number.isFinite(h.value) && h.value > 0 ? h.value : 0), 0);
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
  return { data: d, warnings };
}

/** Finds the politicians in a payload: an array, { profiles: [...] }, { politicians: [...] }, { data: ... } or one object. */
export function extractProfiles(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (!isObj(body)) return [];
  for (const k of ['profiles', 'politicians', 'items', 'data']) {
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
const POSSESSIVE = { she: 'her', he: 'his', they: 'their' } as const;
const free = ({ signal: _s, ...t }: ProfileTrade) => t;

export function publicView(p: ProfileData, trades: ProfileTrade[], updatedAt: Date, now = new Date()) {
  const holdings = p.holdings ?? [];
  const positions = p.positions ?? [];
  const counts = { all: trades.length, buy: 0, sell: 0, gift: 0, other: 0 };
  for (const t of trades) counts[t.kind]++;

  const stats: { k: string; v: string; sub: string }[] = [];
  if (p.netWorth) stats.push({ k: 'EST. NET WORTH', v: p.netWorth.value, sub: [p.netWorth.source, longDate(p.netWorth.asOf)].filter(Boolean).join(', ') });
  if (trades.length) {
    const thisYear = String(now.getUTCFullYear());
    const year = trades.some((t) => t.tradeDate.startsWith(thisYear)) ? thisYear : trades[0].tradeDate.slice(0, 4);
    const inYear = trades.filter((t) => t.tradeDate.startsWith(year));
    if (/^\d{4}$/.test(year))
      stats.push({ k: `TRADES IN ${year}`, v: String(inYear.length), sub: `${new Set(inYear.map((t) => t.ticker)).size} companies` });
    const last = trades.map((t) => t.filedDate).filter(isIso).sort().at(-1);
    if (last) {
      const names = [...new Set(trades.filter((t) => t.filedDate === last).map((t) => t.company))].slice(0, 2);
      stats.push({ k: 'LAST FILING', v: monthDay(last), sub: `${last.slice(0, 4)} · ${names.join(', ')}` });
    }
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
    { text: [p.party, p.chamber, p.district].filter(Boolean).join(' · '), tone: 'dark' as const },
    { text: p.status ?? '', tone: 'warm' as const },
  ].filter((t) => t.text);

  return {
    slug: p.slug,
    name: p.name,
    possessive: POSSESSIVE[p.pronouns ?? 'they'],
    tags,
    bio: p.bio ?? '',
    stats,
    latestMove,
    readTitle: p.read?.title || (p.read?.body ? 'Our read' : null),
    hasRead: !!p.read?.body,
    hasSignal: !!p.signal?.label,
    holdingCount: holdings.length,
    topHolding: holdings[0] ?? null,
    topShare: holdings.length >= 3 ? Math.round(holdings.slice(0, 3).reduce((a, h) => a + h.weight, 0)) : null,
    tradeCounts: counts,
    freeTrades: trades.slice(0, 2).map(free),
    tradesSince: trades.map((t) => t.tradeDate).filter(isIso).sort()[0] ?? null,
    positionCount: positions.length,
    freePosition: positions[0] ?? null,
    performance,
    news: (p.news ?? []).map(({ take: _t, ...n }) => n),
    updatedAt: updatedAt.toISOString(),
  };
}

export function memberView(p: ProfileData, trades: ProfileTrade[]) {
  return {
    signal: p.signal?.label ? p.signal : null,
    read: p.read?.body ?? null,
    holdings: p.holdings ?? [],
    trades,
    positions: p.positions ?? [],
    takes: Object.fromEntries((p.news ?? []).filter((n) => n.take).map((n) => [n.id, n.take])),
  };
}
