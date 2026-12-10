// The trade feed. The data provider POSTs new trades with a secret token; members read them.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { fail, type AppEnv, type Deps } from '../context.ts';
import { hasAccess } from '../lib/access.ts';
import { extractItems, normalize, sameSecret, tokenFrom } from '../lib/trades.ts';

const MAX_ITEMS = 1000;

export function tradeRoutes(deps: Deps) {
  const { sql, config } = deps;
  const app = new Hono<AppEnv>();
  const isProvider = (h: Headers) => sameSecret(tokenFrom(h), config.tradesWebhookSecret);

  app.post(
    '/',
    bodyLimit({ maxSize: 1024 * 1024, onError: (c) => fail(c, 413, 'Body too large (max 1 MB). Send trades in smaller batches.') }),
    async (c) => {
      if (!config.tradesWebhookSecret) return fail(c, 503, 'Trade webhook not configured: set TRADES_WEBHOOK_SECRET.');
      if (!isProvider(c.req.raw.headers)) return fail(c, 401, 'Missing or wrong token.');
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch {
        return fail(c, 400, 'Body must be JSON.');
      }
      const items = extractItems(body);
      if (items.length === 0) return fail(c, 400, 'No trades found in the body.');
      if (items.length > MAX_ITEMS) return fail(c, 413, `At most ${MAX_ITEMS} trades per request.`);

      let stored = 0;
      let duplicates = 0;
      const rejected: { index: number; error: string }[] = [];
      await sql.begin(async (tx) => {
        for (const [index, raw] of items.entries()) {
          const t = normalize(raw);
          if ('error' in t) {
            rejected.push({ index, error: t.error });
            continue;
          }
          const inserted = await tx`
            INSERT INTO trades (id, name, ticker, action, size, trade_date, filing_date, category, raw)
            VALUES (${t.id}, ${t.name}, ${t.ticker}, ${t.action}, ${t.size}, ${t.tradeDate}, ${t.filingDate}, ${t.category},
                    ${JSON.stringify(t.raw)}::jsonb)
            ON CONFLICT (id) DO NOTHING RETURNING id`;
          if (inserted.length) stored++;
          else duplicates++;
        }
      });
      // 200 even if some items were rejected, so the provider does not resend the good ones.
      const ok = stored + duplicates > 0;
      return c.json({ ok, received: items.length, stored, duplicates, rejected }, ok ? 200 : 422);
    },
  );

  // Members (or the provider, to check that trades arrive) can read the feed.
  // GET /api/trades?limit=50&offset=0&ticker=NVDA&category=politic&q=pelosi  (category and q match anywhere in the text)
  app.get('/', async (c) => {
    const provider = isProvider(c.req.raw.headers);
    if (!provider) {
      const user = c.get('user');
      if (!user) return fail(c, 401, 'Please log in.');
      if (!(await hasAccess(sql, user.id))) return fail(c, 402, 'An active membership is needed to see this.');
    }
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200);
    const offset = Math.min(Math.max(Number(c.req.query('offset')) || 0, 0), 100_000);
    const ticker = (c.req.query('ticker') || '').trim().toUpperCase().slice(0, 12);
    const category = (c.req.query('category') || '').trim().slice(0, 40);
    const q = (c.req.query('q') || '').trim().slice(0, 80);
    // "contains" pattern for ILIKE, with the user's own % _ \ escaped
    const contains = (s: string) => `%${s.replace(/[\\%_]/g, (m) => '\\' + m)}%`;

    const where = sql`
      WHERE (${ticker} = '' OR ticker = ${ticker})
        AND (${category} = '' OR category ILIKE ${contains(category)})
        AND (${q} = '' OR name ILIKE ${contains(q)} OR ticker ILIKE ${contains(q)})`;
    const [rows, [count]] = await Promise.all([
      sql`
        SELECT id, name, ticker, action, size, trade_date, filing_date, category, received_at ${provider ? sql`, raw` : sql``}
        FROM trades ${where}
        ORDER BY filing_date DESC, received_at DESC, id
        LIMIT ${limit} OFFSET ${offset}`,
      sql<{ total: number }[]>`SELECT count(*)::int AS total FROM trades ${where}`,
    ]);
    return c.json({
      total: count?.total ?? 0,
      limit,
      offset,
      trades: rows.map((r) => ({
        id: r.id,
        name: r.name,
        ticker: r.ticker,
        action: r.action,
        size: r.size,
        tradeDate: r.trade_date,
        filingDate: r.filing_date,
        category: r.category,
        receivedAt: r.received_at,
        ...(provider ? { raw: r.raw } : {}),
      })),
    });
  });

  return app;
}
