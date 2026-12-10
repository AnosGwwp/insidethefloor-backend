// GET /api/members/emails: the email addresses of everyone with an active membership, for a trusted
// partner who grants access to member files (e.g. a shared Google Drive folder).
// Called server to server with its own secret (MEMBERS_API_SECRET), never from the browser.
// The list is always the current state: whoever is no longer on it should lose access.
import { Hono } from 'hono';
import { fail, type AppEnv, type Deps } from '../context.ts';
import { activeMembers } from '../lib/access.ts';
import { sameSecret, tokenFrom } from '../lib/trades.ts';

export function memberRoutes(deps: Deps) {
  const { sql, config, log } = deps;
  const app = new Hono<AppEnv>();

  app.get('/emails', async (c) => {
    if (!config.membersApiSecret) return fail(c, 503, 'Members API not configured: set MEMBERS_API_SECRET.');
    if (!sameSecret(tokenFrom(c.req.raw.headers), config.membersApiSecret)) return fail(c, 401, 'Missing or wrong token.');
    const rows = await activeMembers(sql);
    log(`members api: sent ${rows.length} member email(s)`);
    return c.json({
      total: rows.length,
      generatedAt: new Date().toISOString(),
      emails: rows.map((r) => r.email),
      members: rows.map((r) => ({ email: r.email, plan: r.plan, paidUntil: r.current_period_end })),
    });
  });

  return app;
}
