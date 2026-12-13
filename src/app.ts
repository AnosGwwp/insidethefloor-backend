// Builds the HTTP app. Kept separate from index.ts so tests can call it without opening a port.
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { loadUser, siteCheck, type AppEnv, type Deps } from './context.ts';
import { authRoutes } from './routes/auth.ts';
import { billingRoutes, stripeWebhookRoute } from './routes/billing.ts';
import { memberRoutes } from './routes/members.ts';
import { profileRoutes } from './routes/profiles.ts';
import { tradeRoutes } from './routes/trades.ts';

export function createApp(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.use('*', secureHeaders({ crossOriginResourcePolicy: 'same-site' }));
  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get('/api/health', async (c) => {
    await deps.sql`SELECT 1`;
    return c.json({ ok: true });
  });

  // Called by Stripe and the data provider, not by browsers: no session cookie involved.
  app.route('/api/stripe/webhook', stripeWebhookRoute(deps));

  app.use('/api/*', siteCheck(deps), loadUser(deps));
  app.route('/api/auth', authRoutes(deps));
  app.route('/api/billing', billingRoutes(deps));
  app.route('/api/members', memberRoutes(deps));
  app.route('/api/trades', tradeRoutes(deps));
  app.route('/api/profiles', profileRoutes(deps));

  app.notFound((c) => c.json({ error: 'Not found.' }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    deps.log('error', c.req.method, c.req.path, err);
    return c.json({ error: 'Something went wrong. Please try again.' }, 500);
  });

  return app;
}
