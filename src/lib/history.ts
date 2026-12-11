// What changed in a politician's holdings and trades between two versions of their profile.
//
// Holdings are matched by ticker, so a new weight shows as "changed". Trades are matched by trade date,
// ticker, type, amount and description, so a new filing date, company name or signal shows as "changed"
// and anything else is a different trade. The same key twice in one list (e.g. two NVDA lines) is
// told apart by its order.
import type { Holding, ProfileData, ProfileTrade } from './profiles.ts';

export const TRACKED = ['holdings', 'trades'] as const;
export type Section = (typeof TRACKED)[number];

export type Diff<T> = { added: T[]; removed: T[]; changed: { before: T; after: T }[] };
export type SectionChange = { section: Section; diff: Diff<Holding> | Diff<ProfileTrade>; snapshot: Holding[] | null };

const holdingKey = (h: Holding) => h.ticker;
const tradeKey = (t: ProfileTrade) => [t.tradeDate, t.ticker, t.kind, t.amount, t.description].join('|');

/** JSON with keys sorted: rows read back from jsonb have their keys in a different order. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

function keyed<T>(items: T[], key: (x: T) => string): Map<string, T> {
  const seen = new Map<string, number>();
  const out = new Map<string, T>();
  for (const x of items) {
    const k = key(x);
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    out.set(n > 1 ? `${k}#${n}` : k, x);
  }
  return out;
}

export function diff<T>(before: T[], after: T[], key: (x: T) => string): Diff<T> {
  const a = keyed(before, key);
  const b = keyed(after, key);
  const out: Diff<T> = { added: [], removed: [], changed: [] };
  for (const [k, x] of b) {
    const old = a.get(k);
    if (old === undefined) out.added.push(x);
    else if (canon(old) !== canon(x)) out.changed.push({ before: old, after: x });
  }
  for (const [k, x] of a) if (!b.has(k)) out.removed.push(x);
  return out;
}

export const size = (d: Diff<unknown>) => d.added.length + d.removed.length + d.changed.length;

/** The tracked sections that `update` sends and that differ from `current` (the profile before the update). */
export function sectionChanges(current: ProfileData | undefined, update: Partial<ProfileData>): SectionChange[] {
  const out: SectionChange[] = [];
  if (update.holdings) {
    const d = diff(current?.holdings ?? [], update.holdings, holdingKey);
    if (size(d)) out.push({ section: 'holdings', diff: d, snapshot: update.holdings });
  }
  if (update.trades) {
    // No trade snapshot: trade lists are long and mostly only grow, so the added/removed trades are the history.
    const d = diff(current?.trades ?? [], update.trades, tradeKey);
    if (size(d)) out.push({ section: 'trades', diff: d, snapshot: null });
  }
  return out;
}
