// GET /api/logos/NVDA.png: a 96×96 logo tile for any ticker (see src/lib/logos.ts). Public, like the logos
// built into the website. 404 when there is no logo: the website then shows the ticker as text.
import { Hono, type Context } from 'hono';
import type { AppEnv, Deps } from '../context.ts';
import { fetchLogoTile, normalizeTicker } from '../lib/logos.ts';
import { RateLimiter } from '../lib/ratelimit.ts';

const DAY = 86_400;
const RETRY_MISSING_DAYS = 7;
const REFRESH_DAYS = 90;

export function logoRoutes(deps: Deps & { fetch?: typeof fetch }) {
  const { sql, log } = deps;
  const app = new Hono<AppEnv>();
  // Each unknown ticker costs one download. Anyone can ask for made-up tickers, so cap downloads overall;
  // tickers already in the database are always served.
  const downloads = new RateLimiter(600, 60 * 60_000);
  const inFlight = new Map<string, Promise<Buffer | null | undefined>>();

  const image = (c: Context<AppEnv>, png: Buffer) =>
    c.body(new Uint8Array(png), 200, {
      'Content-Type': 'image/png',
      'Cache-Control': `public, max-age=${7 * DAY}, stale-while-revalidate=${30 * DAY}`,
    });
  const none = (c: Context<AppEnv>, maxAge: number) =>
    c.body(null, 404, { 'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store' });

  /** Downloads, stores and returns a tile; null = no logo exists; undefined = could not check right now. */
  async function download(ticker: string): Promise<Buffer | null | undefined> {
    if (downloads.hit('all')) return undefined;
    let tile: Buffer | null;
    try {
      tile = await fetchLogoTile(ticker, deps.fetch);
    } catch (e) {
      log('logo', ticker, (e as Error).message);
      return undefined;
    }
    await sql`
      INSERT INTO logos (ticker, image, fetched_at) VALUES (${ticker}, ${tile}, now())
      ON CONFLICT (ticker) DO UPDATE SET image = EXCLUDED.image, fetched_at = now()`;
    return tile;
  }

  app.get('/:file', async (c) => {
    const m = /^(.+)\.png$/i.exec(c.req.param('file'));
    const ticker = m && normalizeTicker(m[1]!);
    if (!ticker) return none(c, DAY);

    const [row] = await sql<{ image: Buffer | null; age_days: number }[]>`
      SELECT image, EXTRACT(EPOCH FROM now() - fetched_at) / 86400 AS age_days FROM logos WHERE ticker = ${ticker}`;
    const fresh = row && Number(row.age_days) < (row.image ? REFRESH_DAYS : RETRY_MISSING_DAYS);
    if (row && (fresh || row.image)) {
      // A stored logo is served even when due for a refresh; the refresh happens in the background.
      if (!fresh && !inFlight.has(ticker)) {
        const p = download(ticker).catch(() => undefined).finally(() => inFlight.delete(ticker));
        inFlight.set(ticker, p);
      }
      return row.image ? image(c, Buffer.from(row.image)) : none(c, DAY);
    }

    let p = inFlight.get(ticker);
    if (!p) {
      p = download(ticker).finally(() => inFlight.delete(ticker));
      inFlight.set(ticker, p);
    }
    const tile = await p;
    if (tile === undefined) return none(c, 0); // try again later
    return tile ? image(c, tile) : none(c, DAY);
  });

  return app;
}
