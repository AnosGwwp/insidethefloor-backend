// Turns whatever the data provider sends into clean trade rows.
import { createHash, timingSafeEqual } from 'node:crypto';

export type Trade = {
  id: string;
  name: string;
  ticker: string;
  action: string;
  size: string;
  tradeDate: string;
  filingDate: string;
  category: string;
  /** The item exactly as the provider sent it */
  raw: Record<string, unknown>;
};

// The provider's field names are not fixed yet, so accept the common spellings.
const FIELDS: Record<Exclude<keyof Trade, 'id' | 'raw'>, string[]> = {
  name: ['name', 'person', 'filer', 'owner', 'politician', 'investor', 'entity', 'who', 'representative', 'senator', 'fund'],
  ticker: ['ticker', 'symbol', 'stock', 'asset_ticker'],
  action: ['action', 'type', 'transaction', 'transaction_type', 'side', 'direction'],
  size: ['size', 'amount', 'value', 'range', 'amount_range', 'shares'],
  tradeDate: ['trade_date', 'transaction_date', 'traded_at', 'traded_on', 'date'],
  filingDate: ['filing_date', 'filed_date', 'filed_at', 'filed_on', 'disclosure_date', 'reported_at', 'report_date'],
  category: ['category', 'tracker', 'group', 'source'],
};

const flat = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');

function pick(item: Record<string, unknown>, aliases: string[]): string {
  const byFlatKey = new Map(Object.entries(item).map(([k, v]) => [flat(k), v]));
  for (const alias of aliases) {
    const v = byFlatKey.get(flat(alias));
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'object') {
      // e.g. { name: { full: "Nancy Pelosi" } } or { size: { min: 1000001, max: 5000000 } }
      const o = v as Record<string, unknown>;
      if (o.min !== undefined && o.max !== undefined) return `${o.min}–${o.max}`;
      const first = Object.values(o).find((x) => typeof x === 'string' || typeof x === 'number');
      if (first !== undefined) return String(first).trim();
      continue;
    }
    return String(v).trim().slice(0, 500);
  }
  return '';
}

/** Finds the list of trades in a payload: an array, or { trades: [...] }, { data: ... }, or a single trade. */
export function extractItems(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    for (const k of ['trades', 'data', 'items', 'events', 'trade']) {
      if (Array.isArray(o[k])) return o[k] as unknown[];
      if (o[k] && typeof o[k] === 'object') return [o[k]];
    }
    return [o];
  }
  return [];
}

/**
 * Dates are stored as YYYY-MM-DD so the feed sorts correctly whatever format the provider uses
 * ("2026-12-01T14:03:00Z", "12/01/2026", "Dec 1, 2026", unix seconds). Unreadable values are kept as sent.
 */
export function isoDate(value: string): string {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return value.slice(0, 10);
  const ms = /^\d{9,10}$/.test(value) ? Number(value) * 1000 : /^\d{12,13}$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  const d = new Date(ms);
  // Date-only strings like "12/01/2026" parse as local midnight; use local parts for those, UTC for timestamps.
  const local = !/\d{1,2}:\d{2}|^\d+$/.test(value);
  const [y, m, day] = local ? [d.getFullYear(), d.getMonth() + 1, d.getDate()] : [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
  return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function normalize(raw: unknown): Trade | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'not an object' };
  const item = raw as Record<string, unknown>;
  const t = Object.fromEntries(Object.entries(FIELDS).map(([field, aliases]) => [field, pick(item, aliases)])) as Record<
    keyof typeof FIELDS,
    string
  >;
  t.ticker = t.ticker.toUpperCase();
  t.tradeDate = isoDate(t.tradeDate);
  t.filingDate = isoDate(t.filingDate);
  if (!t.name) return { error: 'missing name' };
  if (!t.ticker) return { error: 'missing ticker' };

  // The same trade sent twice gets the same id, so it is stored once.
  const providerId = pick(item, ['id', 'trade_id', 'uuid', 'event_id']);
  // With the provider's own id, a trade sent again with corrected values replaces the stored one.
  const fingerprint = providerId || [t.name, t.ticker, t.action, t.size, t.tradeDate, t.filingDate].join('|').toLowerCase();
  return { id: idOf(fingerprint), ...t, raw: item };
}

/** Our id for a trade: from the provider's id, or from its fields when it came without one. */
export const idOf = (fingerprint: string) => createHash('sha256').update(fingerprint).digest('hex').slice(0, 24);

/**
 * The stored ids a delete request can mean. A string is our id (as GET /api/trades lists it) or the provider's own id;
 * an object is the trade as it was sent, so a trade sent without an id can be removed by sending it again.
 */
export function idsToDelete(entry: unknown): string[] {
  if (typeof entry === 'string' || typeof entry === 'number') {
    const s = String(entry).trim().slice(0, 500);
    return s ? [...new Set([s, idOf(s)])] : [];
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
  const providerId = pick(entry as Record<string, unknown>, ['id', 'trade_id', 'uuid', 'event_id']);
  if (providerId) return idsToDelete(providerId);
  const t = normalize(entry);
  return 'error' in t ? [] : [t.id];
}

/** The token may come as "Authorization: Bearer …" or an X-Webhook-Secret / X-Webhook-Token / X-Api-Key header. */
export function tokenFrom(headers: Headers): string {
  const bearer = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  return bearer || headers.get('x-webhook-secret') || headers.get('x-webhook-token') || headers.get('x-api-key') || '';
}

export function sameSecret(given: string, secret: string): boolean {
  if (!given || !secret) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}
