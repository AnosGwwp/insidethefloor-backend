// The member dashboard's own data.
//
//   GET  /api/dashboard/settings   logged in   the member's follows, portfolio and alert choices
//   POST /api/dashboard/settings   logged in   save them: { settings: {...} }; only the keys sent change
//   GET  /api/dashboard/board      members     leaderboard: 12-month return and hit rate per profile, from its own data
//   GET  /api/dashboard/news       members     news items from the profiles, newest first; ?people=slug,slug for some only
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { browserGuard, fail, readJson, requireUser, type AppEnv, type Deps } from '../context.ts';
import { hasAccess } from '../lib/access.ts';
import { cleanSettings, DEFAULT_SETTINGS, hitRate, yearReturn, type Settings } from '../lib/dashboard.ts';
import { subtitleOf, type Category } from '../lib/profiles.ts';
import { RateLimiter } from '../lib/ratelimit.ts';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BOARD_TTL = 60_000;

export function dashboardRoutes(deps: Deps) {
  const { sql } = deps;
  const app = new Hono<AppEnv>();
  const saves = new RateLimiter(120, 60_000);

  app.use(
    '*',
    browserGuard(deps),
    bodyLimit({ maxSize: 48 * 1024, onError: (c) => fail(c, 413, 'Request too large.') }),
  );

  const membersOnly = async (c: Context<AppEnv>) => {
    const user = c.get('user');
    if (!user) return fail(c, 401, 'Please log in.');
    if (!(await hasAccess(sql, user.id))) return fail(c, 402, 'An active membership is needed to see this.');
    return null;
  };

  const load = async (userId: string): Promise<Settings> => {
    const [row] = await sql<{ data: unknown }[]>`SELECT data FROM user_settings WHERE user_id = ${userId}`;
    return row ? cleanSettings(row.data) : { ...DEFAULT_SETTINGS };
  };

  app.get('/settings', requireUser, async (c) => c.json({ settings: await load(c.get('user')!.id) }));

  app.post('/settings', requireUser, async (c) => {
    const user = c.get('user')!;
    const wait = saves.hit(user.id);
    if (wait) return fail(c, 429, 'Too many changes at once. Try again in a moment.', { retryAfter: wait });
    const body = await readJson(c);
    if (!body.settings || typeof body.settings !== 'object') return fail(c, 400, 'Send { settings: {...} }.');
    const next = cleanSettings(body.settings, await load(user.id));
    await sql`
      INSERT INTO user_settings (user_id, data, updated_at) VALUES (${user.id}, ${sql.json(next as never)}, now())
      ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
    return c.json({ settings: next });
  });

  type BoardRow = {
    slug: string;
    name: string;
    category: Category;
    info: Parameters<typeof subtitleOf>[0] & { aliases?: string[] };
    perf: unknown;
    pos: unknown;
    own_trades: number | null;
  };
  let board: { at: number; body: unknown } | null = null;

  app.get('/board', async (c) => {
    const denied = await membersOnly(c);
    if (denied) return denied;
    if (board && Date.now() - board.at < BOARD_TTL) return c.json(board.body);
    const [rows, counts] = await Promise.all([
      sql<BoardRow[]>`
        SELECT slug, name, category,
               jsonb_build_object('party', data->'party', 'chamber', data->'chamber', 'district', data->'district', 'firm', data->'firm',
                                  'role', data->'role', 'location', data->'location', 'aliases', data->'aliases') AS info,
               data->'performance' AS perf, data->'positions' AS pos,
               CASE WHEN jsonb_typeof(data->'trades') = 'array' THEN jsonb_array_length(data->'trades') END AS own_trades
        FROM profiles`,
      sql<{ n: string; count: number }[]>`SELECT lower(name) AS n, count(*)::int AS count FROM trades GROUP BY 1`,
    ]);
    const feed = new Map(counts.map((r) => [r.n, r.count]));
    const body = {
      updatedAt: new Date().toISOString(),
      board: rows.map((r) => {
        const year = yearReturn(r.perf);
        const hit = hitRate(r.pos);
        const names = [...new Set([r.name, ...(Array.isArray(r.info.aliases) ? r.info.aliases : [])].map((n) => String(n).toLowerCase()))];
        const trades = r.own_trades ?? names.reduce((a, n) => a + (feed.get(n) ?? 0), 0);
        return {
          slug: r.slug,
          name: r.name,
          category: r.category,
          subtitle: subtitleOf(r.info, r.category),
          ret12: year?.ret ?? null,
          sp500: year?.sp500 ?? null,
          from: year?.from ?? null,
          to: year?.to ?? null,
          hitRate: hit?.rate ?? null,
          positions: hit?.count ?? 0,
          trades,
        };
      }),
    };
    board = { at: Date.now(), body };
    return c.json(body);
  });

  app.get('/news', async (c) => {
    const denied = await membersOnly(c);
    if (denied) return denied;
    const people = (c.req.query('people') || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length <= 80 && SLUG.test(s))
      .slice(0, 60);
    type Row = { slug: string; name: string; category: Category; news: unknown };
    const rows = await sql<Row[]>`
      SELECT slug, name, category, data->'news' AS news FROM profiles
      WHERE jsonb_typeof(data->'news') = 'array' AND (${people.length === 0} OR slug = ANY(${people}))`;
    const items = rows.flatMap((r) =>
      (r.news as { id?: unknown; date?: unknown; source?: unknown; title?: unknown; url?: unknown }[])
        .filter((n) => n && typeof n.title === 'string' && n.title)
        .map((n) => ({
          slug: r.slug,
          name: r.name,
          category: r.category,
          id: String(n.id ?? ''),
          date: typeof n.date === 'string' ? n.date : '',
          source: typeof n.source === 'string' ? n.source : '',
          title: String(n.title),
          url: typeof n.url === 'string' && /^https?:\/\//.test(n.url) ? n.url : '',
        })),
    );
    items.sort((a, b) => b.date.localeCompare(a.date));
    return c.json({ news: items.slice(0, 120) });
  });

  return app;
}
