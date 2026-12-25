// Test harness: a real Postgres (PGlite, in WebAssembly) and a fake Stripe that keeps objects in memory.
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import Stripe from 'stripe';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { connect, migrate } from '../src/db.ts';
import type { StripeClient } from '../src/lib/billing.ts';

export const SITE = 'http://localhost:3000';
export const WEBHOOK_SECRET = 'whsec_test_secret';
export const TRADES_SECRET = 'trades-secret-0123456789abcdef';
export const MEMBERS_SECRET = 'members-secret-0123456789abcdef';

export async function setup(env: Record<string, string> = {}, extra: { fetch?: typeof fetch } = {}) {
  const db = await PGlite.create();
  const port = 40000 + Math.floor(Math.random() * 20000);
  const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1' });
  await server.start();
  const sql = connect(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`, { max: 1, ssl: false });
  await migrate(sql, () => {});

  const config = loadConfig({
    PUBLIC_SITE_URL: SITE,
    STRIPE_SECRET_KEY: 'sk_test_fake',
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_PRICE_YEARLY: 'price_yearly',
    STRIPE_PRICE_MONTHLY: 'price_monthly',
    TRADES_WEBHOOK_SECRET: TRADES_SECRET,
    MEMBERS_API_SECRET: MEMBERS_SECRET,
    COOKIE_SECURE: 'false',
    ...env,
  });

  const real = new Stripe('sk_test_fake');
  const fake = {
    subscriptions: new Map<string, Stripe.Subscription>(),
    invoices: new Map<string, Stripe.Invoice>(),
    checkoutCalls: [] as Stripe.Checkout.SessionCreateParams[],
    customerCount: 0,
  };
  const stripe: StripeClient = {
    customers: { create: async () => ({ id: `cus_${++fake.customerCount}` }) },
    checkout: {
      sessions: {
        create: async (p) => {
          fake.checkoutCalls.push(p);
          return { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' };
        },
      },
    },
    billingPortal: { sessions: { create: async () => ({ url: 'https://billing.stripe.com/p/session/test' }) } },
    subscriptions: {
      retrieve: async (id) => {
        const s = fake.subscriptions.get(id);
        if (!s) throw new Error(`no such subscription ${id}`);
        return s;
      },
    },
    invoices: {
      retrieve: async (id) => {
        const i = fake.invoices.get(id);
        if (!i) throw new Error(`no such invoice ${id}`);
        return i;
      },
    },
    webhooks: real.webhooks,
  };

  const logs: unknown[][] = [];
  const deps = { sql, stripe, config, log: (...a: unknown[]) => logs.push(a), ...(extra.fetch ? { fetch: extra.fetch } : {}) };
  const app = createApp(deps);

  async function close() {
    await sql.end({ timeout: 1 });
    await server.stop();
    await db.close();
  }

  /** Sends a Stripe event with a valid signature. */
  function sendEvent(id: string, type: string, object: object) {
    const payload = JSON.stringify({ id, object: 'event', type, data: { object }, created: Math.floor(Date.now() / 1000) });
    const header = real.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    return app.request('/api/stripe/webhook', { method: 'POST', body: payload, headers: { 'stripe-signature': header } });
  }

  return { app, sql, fake, logs, close, sendEvent, deps };
}

/** A browser-like client that keeps the session cookie between calls. */
export function browser(
  app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> },
  defaults: Record<string, string> | (() => Record<string, string>) = {},
) {
  let cookie = '';
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(path, {
      method,
      headers: {
        origin: SITE,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
        ...(typeof defaults === 'function' ? defaults() : defaults),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) {
      const [pair] = set.split(';');
      cookie = /=$/.test(pair!) || /Max-Age=0/i.test(set) ? '' : pair!;
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }
  return {
    get: (p: string, h?: Record<string, string>) => call('GET', p, undefined, h),
    post: (p: string, b: unknown = {}, h?: Record<string, string>) => call('POST', p, b, h),
    get cookie() {
      return cookie;
    },
  };
}

export const inDays = (d: number) => Math.floor(Date.now() / 1000) + d * 86_400;

export function subscription(id: string, customer: string, opts: { status?: string; price?: string; periodEnd?: number; userId?: string } = {}) {
  return {
    id,
    object: 'subscription',
    customer,
    status: opts.status ?? 'active',
    created: Math.floor(Date.now() / 1000),
    cancel_at_period_end: false,
    cancel_at: null,
    canceled_at: opts.status === 'canceled' ? Math.floor(Date.now() / 1000) : null,
    metadata: opts.userId ? { user_id: opts.userId } : {},
    items: {
      object: 'list',
      data: [
        {
          id: 'si_1',
          current_period_end: opts.periodEnd ?? inDays(365),
          current_period_start: Math.floor(Date.now() / 1000),
          price: { id: opts.price ?? 'price_yearly', recurring: { interval: 'year' } },
        },
      ],
    },
  } as unknown as Stripe.Subscription;
}
