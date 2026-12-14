// Profiles for the website: politicians (/politicians/<slug>), billionaires (/billionaires/<slug>),
// hedge funds (/hedge-funds/<slug>) and investment funds (/investment-funds/<slug>).
//
//   POST   /api/profiles          provider's token   add or update one or more profiles (only the sections sent change)
//   DELETE /api/profiles/:slug    provider's token   remove a profile
//   GET    /api/profiles?category anyone             list of profiles (with aliases, for linking feed names to them)
//   GET    /api/profiles/:slug    anyone             the free part; members (and the provider) also get the locked part.
//                                                    An alias works too (e.g. ken-griffin → citadel): the reply has the real slug.
//                                                    Trades come 500 at a time, newest first; the counts and stats cover all of them.
//   GET    /api/profiles/:slug/trades?offset=500     members, provider   older trades, 500 at a time
//   GET    /api/profiles/:slug/history       members, provider   what changed in the holdings and trades, newest first
//   GET    /api/profiles/:slug/history/:id   members, provider   one change, with the whole holdings list as it was then
//
// The locked part (every holding, every trade with our signal, our read and takes, open bets) is only
// ever sent to members, so visitors cannot find it in the page source.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { fail, type AppEnv, type Deps } from '../context.ts';
import { hasAccess } from '../lib/access.ts';
import { sectionChanges, TRACKED, type Section } from '../lib/history.ts';
import {
  CATEGORIES,
  categoryOf,
  extractProfiles,
  kindOf,
  statYear,
  TRADE_PAGE,
  fromFeed,
  memberView,
  parseProfile,
  publicView,
  subtitleOf,
  tradeSummary,
  type Category,
  type FeedTrade,
  type ProfileData,
  type ProfileTrade,
  type TradeSummary,
} from '../lib/profiles.ts';
import { sameSecret, tokenFrom } from '../lib/trades.ts';

const MAX_PROFILES = 100;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const validSlug = (s: string) => s.length <= 80 && SLUG.test(s);

type ChangeRow = { id: string; slug: string; section: Section; changed_at: Date; added: number; removed: number; changed: number; diff: unknown; snapshot?: unknown };
const change = (r: ChangeRow) => ({
  id: Number(r.id),
  section: r.section,
  changedAt: r.changed_at,
  counts: { added: r.added, removed: r.removed, changed: r.changed },
  ...(r.diff as object),
  ...(r.snapshot !== undefined ? { snapshot: r.snapshot } : {}),
});

export function profileRoutes(deps: Deps) {
  const { sql, config, log } = deps;
  const app = new Hono<AppEnv>();
  const isProvider = (h: Headers) => !!config.tradesWebhookSecret && sameSecret(tokenFrom(h), config.tradesWebhookSecret);
  /** null if allowed to see the locked part, else the error response. */
  const lockedOut = async (c: Context<AppEnv>) => {
    if (isProvider(c.req.raw.headers)) return null;
    const user = c.get('user');
    if (!user) return fail(c, 401, 'Please log in.');
    if (!(await hasAccess(sql, user.id))) return fail(c, 402, 'An active membership is needed to see this.');
    return null;
  };

  type ProfileRow = { data: ProfileData; category: Category; updated_at: Date };
  /** By slug, else by one of the profile's other names (e.g. /hedge-funds/ken-griffin finds Citadel). */
  const findProfile = async (slug: string): Promise<ProfileRow | undefined> => {
    const bySlug = await sql<ProfileRow[]>`SELECT data, category, updated_at FROM profiles WHERE slug = ${slug}`;
    if (bySlug.length) return bySlug[0];
    const [row] = await sql<ProfileRow[]>`SELECT data, category, updated_at FROM profiles WHERE data->'aliasKeys' ? ${slug} ORDER BY updated_at DESC LIMIT 1`;
    return row;
  };
  // A profile without a trade list of its own shows the trade feed's trades under any of its names.
  const feedNames = (p: ProfileData) => [...new Set([p.name, ...(p.aliases ?? [])].map((n) => n.toLowerCase()))];
  const feedPage = async (names: string[], offset: number) =>
    fromFeed(
      await sql<FeedTrade[]>`
        SELECT ticker, action, size, trade_date, filing_date FROM trades
        WHERE lower(name) IN ${sql(names)}
        ORDER BY trade_date DESC, filing_date DESC, id LIMIT ${TRADE_PAGE} OFFSET ${offset}`,
    );
  /** The same summary tradeSummary() works out from a list, counted in the database over all of the feed's trades. */
  const feedSummary = async (names: string[], now: Date): Promise<TradeSummary> => {
    const iso = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
    const thisYear = String(now.getUTCFullYear());
    const [byAction, [span]] = await Promise.all([
      sql<{ action: string; n: number }[]>`SELECT action, count(*)::int AS n FROM trades WHERE lower(name) IN ${sql(names)} GROUP BY action`,
      sql<{ since: string | null; newest: string | null; last: string | null; this_year: boolean }[]>`
        SELECT min(trade_date) FILTER (WHERE trade_date ~ ${iso}) AS since, max(trade_date) AS newest,
               max(filing_date) FILTER (WHERE filing_date ~ ${iso}) AS last, bool_or(trade_date LIKE ${thisYear + '-%'}) AS this_year
        FROM trades WHERE lower(name) IN ${sql(names)}`,
    ]);
    const counts = { all: 0, buy: 0, sell: 0, gift: 0, other: 0 };
    for (const r of byAction) {
      counts.all += r.n;
      counts[kindOf(r.action)] += r.n;
    }
    if (!counts.all) return { counts, since: null, year: null, lastFiling: null };
    const y = statYear(!!span?.this_year, span?.newest ?? undefined, now);
    const [[inYear], lastNames] = await Promise.all([
      sql<{ n: number; c: number }[]>`
        SELECT count(*)::int AS n, count(DISTINCT ticker)::int AS c FROM trades WHERE lower(name) IN ${sql(names)} AND trade_date LIKE ${y + '-%'}`,
      span?.last
        ? sql<{ ticker: string }[]>`
            SELECT ticker FROM trades WHERE lower(name) IN ${sql(names)} AND filing_date = ${span.last}
            GROUP BY ticker ORDER BY max(trade_date) DESC, ticker LIMIT 2`
        : Promise.resolve([]),
    ]);
    return {
      counts,
      since: span?.since ?? null,
      year: /^[0-9]{4}$/.test(y) ? { year: y, count: inYear?.n ?? 0, companies: inYear?.c ?? 0 } : null,
      lastFiling: span?.last ? { date: span.last, names: lastNames.map((r) => r.ticker) } : null,
    };
  };

  app.post(
    '/',
    bodyLimit({ maxSize: 5 * 1024 * 1024, onError: (c) => fail(c, 413, 'Body too large (max 5 MB). Send fewer profiles per request.') }),
    async (c) => {
      if (!config.tradesWebhookSecret) return fail(c, 503, 'Profile webhook not configured: set TRADES_WEBHOOK_SECRET.');
      if (!isProvider(c.req.raw.headers)) return fail(c, 401, 'Missing or wrong token.');
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch {
        return fail(c, 400, 'Body must be JSON.');
      }
      const items = extractProfiles(body);
      if (items.length === 0) return fail(c, 400, 'No profiles found in the body.');
      if (items.length > MAX_PROFILES) return fail(c, 413, `At most ${MAX_PROFILES} profiles per request.`);

      const created: string[] = [];
      const updated: string[] = [];
      const rejected: { index: number; error: string }[] = [];
      const warnings: { slug: string; warning: string }[] = [];
      const changes: { slug: string; section: Section; added: number; removed: number; changed: number }[] = [];
      await sql.begin(async (tx) => {
        for (const [index, raw] of items.entries()) {
          const parsed = parseProfile(raw);
          if ('error' in parsed) {
            rejected.push({ index, error: parsed.error });
            continue;
          }
          const { data, category, warnings: w } = parsed;
          for (const warning of w) warnings.push({ slug: data.slug, warning });
          // The profile as it is now, locked until the end of the transaction, to record what this POST changes.
          const [current] = await tx<{ data: ProfileData }[]>`SELECT data FROM profiles WHERE slug = ${data.slug} FOR UPDATE`;
          const sectionDiffs = sectionChanges(current?.data, data);
          // tx.json, not a string with ::jsonb: that would store a JSON string instead of an object.
          const json = tx.json(data as never);
          const rawJson = tx.json(raw as never);
          const recordChanges = async () => {
            for (const { section, diff, snapshot } of sectionDiffs) {
              const counts = { added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length };
              await tx`
                INSERT INTO profile_changes (slug, section, added, removed, changed, diff, snapshot)
                VALUES (${data.slug}, ${section}, ${counts.added}, ${counts.removed}, ${counts.changed}, ${tx.json(diff as never)},
                        ${snapshot ? tx.json(snapshot as never) : null})`;
              changes.push({ slug: data.slug, section, ...counts });
            }
          };
          if (data.name) {
            const [row] = await tx<{ created: boolean }[]>`
              INSERT INTO profiles (slug, name, category, data, raw)
              VALUES (${data.slug}, ${data.name}, ${category ?? 'politician'}, ${json}, ${rawJson})
              ON CONFLICT (slug) DO UPDATE
                SET name = EXCLUDED.name, data = profiles.data || EXCLUDED.data, raw = EXCLUDED.raw, updated_at = now(),
                    category = COALESCE(${category}, profiles.category)
              RETURNING (xmax = 0) AS created`;
            (row!.created ? created : updated).push(data.slug);
            await recordChanges();
          } else {
            const rows = await tx`
              UPDATE profiles SET data = data || ${json}, raw = ${rawJson}, updated_at = now(), category = COALESCE(${category}, category)
              WHERE slug = ${data.slug} RETURNING slug`;
            if (rows.length) {
              updated.push(data.slug);
              await recordChanges();
            } else rejected.push({ index, error: `no profile "${data.slug}" yet: send the name to add one` });
          }
        }
      });
      const ok = created.length + updated.length > 0;
      log('profiles', { created: created.length, updated: updated.length, rejected: rejected.length, changes: changes.length });
      return c.json({ ok, received: items.length, created, updated, changes, rejected, warnings }, ok ? 200 : 422);
    },
  );

  app.delete('/:slug', async (c) => {
    if (!isProvider(c.req.raw.headers)) return fail(c, 401, 'Missing or wrong token.');
    const rows = await sql`DELETE FROM profiles WHERE slug = ${c.req.param('slug')} RETURNING slug`;
    return rows.length ? c.json({ ok: true }) : fail(c, 404, 'No such profile.');
  });

  // GET /api/profiles?category=hedge-fund  (category is optional; loose spellings such as "hedge funds" work)
  app.get('/', async (c) => {
    const asked = c.req.query('category') || '';
    const category = asked ? categoryOf(asked) : null;
    if (asked && !category) return fail(c, 400, `category must be one of: ${CATEGORIES.join(', ')}.`);
    type Row = { slug: string; name: string; category: Category; data: Pick<ProfileData, 'party' | 'chamber' | 'district' | 'firm' | 'role' | 'location' | 'aliases'>; updated_at: Date };
    const rows = await sql<Row[]>`
      SELECT slug, name, category, updated_at,
             jsonb_build_object('party', data->'party', 'chamber', data->'chamber', 'district', data->'district', 'firm', data->'firm',
                                'role', data->'role', 'location', data->'location', 'aliases', data->'aliases') AS data
      FROM profiles WHERE (${category ?? ''} = '' OR category = ${category ?? ''})
      ORDER BY name`;
    return c.json({
      profiles: rows.map((r) => ({
        slug: r.slug,
        name: r.name,
        category: r.category,
        subtitle: subtitleOf(r.data, r.category),
        aliases: r.data.aliases ?? [],
        party: r.data.party ?? null,
        chamber: r.data.chamber ?? null,
        district: r.data.district ?? null,
        updatedAt: r.updated_at,
      })),
    });
  });

  // GET /api/profiles/:slug/history?section=holdings|trades&limit=50&before=<id>
  // Newest first. For the next page, pass the `next` value as `before`. Kept after a profile is deleted.
  app.get('/:slug/history', async (c) => {
    const slug = c.req.param('slug');
    if (!validSlug(slug)) return fail(c, 404, 'No such profile.');
    const denied = await lockedOut(c);
    if (denied) return denied;
    const section = c.req.query('section') || '';
    if (section && !(TRACKED as readonly string[]).includes(section)) return fail(c, 400, `section must be one of: ${TRACKED.join(', ')}.`);
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200);
    const before = Math.max(Math.floor(Number(c.req.query('before'))) || 0, 0);
    const rows = await sql<ChangeRow[]>`
      SELECT id, slug, section, changed_at, added, removed, changed, diff FROM profile_changes
      WHERE slug = ${slug} AND (${section} = '' OR section = ${section}) AND (${before} = 0 OR id < ${before})
      ORDER BY id DESC LIMIT ${limit + 1}`;
    if (!rows.length && !before) {
      const [exists] = await sql`SELECT 1 FROM profiles WHERE slug = ${slug}`;
      if (!exists) return fail(c, 404, 'No such profile.');
    }
    const page = rows.slice(0, limit);
    return c.json({ slug, changes: page.map(change), next: rows.length > limit ? Number(page.at(-1)!.id) : null });
  });

  app.get('/:slug/history/:id', async (c) => {
    const slug = c.req.param('slug');
    const id = Number(c.req.param('id'));
    if (!validSlug(slug) || !Number.isSafeInteger(id) || id < 1) return fail(c, 404, 'No such change.');
    const denied = await lockedOut(c);
    if (denied) return denied;
    const [row] = await sql<ChangeRow[]>`
      SELECT id, slug, section, changed_at, added, removed, changed, diff, snapshot FROM profile_changes
      WHERE slug = ${slug} AND id = ${id}`;
    return row ? c.json({ slug, change: change(row) }) : fail(c, 404, 'No such change.');
  });

  app.get('/:slug', async (c) => {
    const slug = c.req.param('slug');
    if (!validSlug(slug)) return fail(c, 404, 'No such profile.');
    const row = await findProfile(slug);
    if (!row) return fail(c, 404, 'No such profile.');
    const p = row.data;
    const now = new Date();

    let trades: ProfileTrade[];
    let summary: TradeSummary | undefined;
    if (p.trades) {
      trades = p.trades.slice(0, TRADE_PAGE);
      summary = tradeSummary(p.trades, now);
    } else {
      const names = feedNames(p);
      [trades, summary] = await Promise.all([feedPage(names, 0), feedSummary(names, now)]);
    }

    const user = c.get('user');
    const member = isProvider(c.req.raw.headers) || (!!user && (await hasAccess(sql, user.id)));
    return c.json({
      access: member ? 'member' : 'visitor',
      profile: publicView(p, row.category, trades, row.updated_at, now, summary),
      member: member ? memberView(p, trades, summary.counts.all) : null,
    });
  });

  // GET /api/profiles/:slug/trades?offset=500  older trades for members, 500 at a time (newest first, as on the page)
  app.get('/:slug/trades', async (c) => {
    const slug = c.req.param('slug');
    if (!validSlug(slug)) return fail(c, 404, 'No such profile.');
    const denied = await lockedOut(c);
    if (denied) return denied;
    const row = await findProfile(slug);
    if (!row) return fail(c, 404, 'No such profile.');
    const offset = Math.min(Math.max(Math.floor(Number(c.req.query('offset'))) || 0, 0), 10_000_000);
    const p = row.data;
    const trades = p.trades ? p.trades.slice(offset, offset + TRADE_PAGE) : await feedPage(feedNames(p), offset);
    return c.json({ slug: p.slug, offset, trades, next: trades.length === TRADE_PAGE ? offset + TRADE_PAGE : null });
  });

  return app;
}
