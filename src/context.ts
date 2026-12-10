// Shared request context: dependencies, the logged-in user, and small guards used by the routes.
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import type { Config } from './config.ts';
import type { Sql } from './db.ts';
import type { StripeClient } from './lib/billing.ts';
import { COOKIE_NAME, userForToken, type User } from './lib/sessions.ts';

export type Deps = {
  sql: Sql;
  stripe: StripeClient;
  config: Config;
  log: (...args: unknown[]) => void;
};

export type AppEnv = { Variables: { user: User | null } };

export const fail = (c: Context, status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 503, error: string, extra: object = {}) =>
  c.json({ error, ...extra }, status);

/** Best guess at the visitor's IP: Netlify's proxy header, then the first X-Forwarded-For hop. */
export function clientIp(c: Context): string {
  return (
    c.req.header('x-nf-client-connection-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.req.header('x-real-ip') ||
    'unknown'
  );
}

/** Loads the user from the session cookie (or null). */
export const loadUser = (deps: Deps) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const token = getCookie(c, COOKIE_NAME);
    c.set('user', token ? await userForToken(deps.sql, token) : null);
    await next();
  });

export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get('user')) return fail(c, 401, 'Please log in.');
  await next();
});

/**
 * CSRF guard for browser calls that change something. Requests must be JSON (a cross-site form
 * cannot send that without a CORS preflight, which this API never approves) and, when the browser
 * says where it came from, that origin must be the website.
 */
export const browserGuard = (deps: Deps) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') return next();
    if (!(c.req.header('content-type') || '').toLowerCase().startsWith('application/json'))
      return fail(c, 415, 'Send JSON (Content-Type: application/json).');
    if (c.req.header('sec-fetch-site') === 'cross-site') return fail(c, 403, 'Cross-site request blocked.');
    const origin = c.req.header('origin');
    if (origin && !deps.config.allowedOrigins.includes(origin.replace(/\/$/, '')))
      return fail(c, 403, 'Request from an unknown website blocked.');
    await next();
  });

/** Reads a small JSON body; returns {} on anything that is not a JSON object. */
export async function readJson(c: Context): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await c.req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
