// The homepage's free monthly newsletter sign-up: stores an email address, nothing else.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { browserGuard, clientIp, fail, readJson, type AppEnv, type Deps } from '../context.ts';
import { normalizeEmail } from '../lib/password.ts';
import { RateLimiter } from '../lib/ratelimit.ts';

export function newsletterRoutes(deps: Deps) {
  const { sql } = deps;
  const app = new Hono<AppEnv>();
  const byIp = new RateLimiter(5, 60 * 60_000);

  app.use(
    '*',
    browserGuard(deps),
    bodyLimit({ maxSize: 2 * 1024, onError: (c) => fail(c, 413, 'Request too large.') }),
  );

  app.post('/', async (c) => {
    const wait = byIp.hit(clientIp(c));
    if (wait) return fail(c, 429, 'Too many sign-ups from here. Try again later.', { retryAfter: wait });
    const email = normalizeEmail((await readJson(c)).email);
    if (!email) return fail(c, 400, 'Enter a valid email address.', { field: 'email' });
    // Same answer whether or not the address was already on the list, so the form can't be used to check who subscribed.
    await sql`INSERT INTO newsletter_subscribers (email) VALUES (${email}) ON CONFLICT (email) DO NOTHING`;
    return c.json({ ok: true });
  });

  return app;
}
