// Shared request context: dependencies, the logged-in user, and small guards used by the routes.
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import type { Config } from './config.ts';
import type { Sql } from './db.ts';
import type { StripeClient } from './lib/billing.ts';
import { validNetlifySignature } from './lib/proxy.ts';
import { cookieName, userForToken, type User } from './lib/sessions.ts';

export type Deps = {
  sql: Sql;
  stripe: StripeClient;
  config: Config;
  log: (...args: unknown[]) => void;
};

export type AppEnv = {
  Variables: {
    user: User | null;
    /** The request came through the website (Netlify signed it), or the API runs without NETLIFY_PROXY_SECRET. */
    viaSite: boolean;
    /** The visitor's IP, worked out once by siteCheck. */
    ip: string;
  };
};

export const fail = (c: Context, status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 502 | 503, error: string, extra: object = {}) =>
  c.json({ error, ...extra }, status);

/** The visitor's IP, as worked out by siteCheck. */
export const clientIp = (c: Context<AppEnv>): string => c.get('ip') || 'unknown';

/**
 * Works out whether a request came through the website, and the visitor's IP.
 * Browsers reach this API only through Netlify (insidertrading.pro/api/*), which signs every forwarded
 * request when NETLIFY_PROXY_SECRET is set. Netlify's x-nf-client-connection-ip header holds the visitor's IP,
 * but anyone calling the API address directly could fake it, so it is only believed on signed requests.
 * Otherwise the IP is the one Caddy saw: Caddy replaces any X-Forwarded-For a caller sends.
 */
export const siteCheck = (deps: Deps) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const secret = deps.config.proxySecret;
    const signed = !!secret && validNetlifySignature(c.req.header('x-nf-sign'), secret);
    // Without a secret (local development, or before it is set up) the old behaviour stays: trust the header.
    const trustNetlify = signed || !secret;
    c.set('viaSite', trustNetlify);
    c.set(
      'ip',
      (trustNetlify && c.req.header('x-nf-client-connection-ip')) ||
        c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
        c.req.header('x-real-ip') ||
        'unknown',
    );
    await next();
  });

/** Loads the user from the session cookie (or null). A login only counts on requests from the website. */
export const loadUser = (deps: Deps) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const token = c.get('viaSite') ? getCookie(c, cookieName(deps.config)) : undefined;
    c.set('user', token ? await userForToken(deps.sql, token) : null);
    await next();
  });

export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get('user')) return fail(c, 401, 'Please log in.');
  await next();
});

/**
 * Guard for the browser-only routes (accounts and payments): they must come through the website.
 * Against CSRF, calls that change something must be JSON (a cross-site form cannot send that without
 * a CORS preflight, which this API never approves) and, when the browser says where it came from,
 * that origin must be the website.
 */
export const browserGuard = (deps: Deps) =>
  createMiddleware<AppEnv>(async (c, next) => {
    // Accounts and payments only work through the website, never by calling the API address directly.
    if (!c.get('viaSite')) return fail(c, 403, 'Please use insidertrading.pro.');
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
