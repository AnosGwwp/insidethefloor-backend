// Local playground: the real API with an in-memory Postgres and a pretend Stripe.
// No Stripe keys or Docker needed. Run `npm run mock` here, then in the site folder:
//   NEXT_PUBLIC_MEMBERS_ENABLED=true npm run dev
// "Paying" skips Stripe, returns to /account and turns the membership on a few seconds later.
import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type Stripe from 'stripe';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { connect, migrate } from '../src/db.ts';
import { syncInvoice, syncSubscription, type StripeClient } from '../src/lib/billing.ts';

const SITE = process.env.PUBLIC_SITE_URL || 'http://localhost:3000';
const db = await PGlite.create();
const pg = new PGLiteSocketServer({ db, port: 54329, host: '127.0.0.1' });
await pg.start();
const sql = connect('postgres://postgres:postgres@127.0.0.1:54329/postgres', { max: 1, ssl: false });
await migrate(sql);

const config = loadConfig({
  PUBLIC_SITE_URL: SITE,
  STRIPE_WEBHOOK_SECRET: 'whsec_mock',
  STRIPE_PRICE_YEARLY: 'price_yearly',
  STRIPE_PRICE_MONTHLY: 'price_monthly',
  TRADES_WEBHOOK_SECRET: 'mock-trades-secret-0123456789',
  COOKIE_SECURE: 'false',
  // Set it to try the website signature locally (a small proxy must then sign /api/* like Netlify does).
  NETLIFY_PROXY_SECRET: process.env.NETLIFY_PROXY_SECRET || '',
  // Swaps: point these at a fake RocketX to try the /swap page (off when ROCKETX_API_KEY is empty).
  ROCKETX_API_KEY: process.env.ROCKETX_API_KEY || '',
  ROCKETX_BASE_URL: process.env.ROCKETX_BASE_URL || '',
  ROCKETX_EVM_REFERRER: process.env.ROCKETX_EVM_REFERRER || '',
  SOLANA_RPC_URL: process.env.SOLANA_RPC_URL || '',
  // Crypto payments: point these at a fake NOWPayments to try them (off when NOWPAYMENTS_API_KEY is empty).
  NOWPAYMENTS_API_KEY: process.env.NOWPAYMENTS_API_KEY || '',
  NOWPAYMENTS_IPN_SECRET: process.env.NOWPAYMENTS_IPN_SECRET || '',
  NOWPAYMENTS_IPN_URL: process.env.NOWPAYMENTS_IPN_URL || '',
  NOWPAYMENTS_BASE_URL: process.env.NOWPAYMENTS_BASE_URL || '',
});

const now = () => Math.floor(Date.now() / 1000);
const subs = new Map<string, Stripe.Subscription>();
const invoices = new Map<string, Stripe.Invoice>();
let n = 0;

const stripe: StripeClient = {
  customers: { create: async () => ({ id: `cus_mock_${++n}` }) },
  checkout: {
    sessions: {
      create: async (p) => {
        const price = p.line_items![0]!.price!;
        const yearly = price === 'price_yearly';
        const id = `sub_mock_${++n}`;
        // Pretend the customer paid and Stripe's webhook arrives 3 seconds later.
        setTimeout(async () => {
          subs.set(id, {
            id,
            customer: p.customer,
            status: 'active',
            created: now(),
            cancel_at_period_end: false,
            cancel_at: null,
            canceled_at: null,
            metadata: p.subscription_data?.metadata ?? {},
            items: { data: [{ current_period_end: now() + (yearly ? 365 : 30) * 86400, price: { id: price, recurring: { interval: yearly ? 'year' : 'month' } } }] },
          } as unknown as Stripe.Subscription);
          const inv = `in_mock_${++n}`;
          invoices.set(inv, {
            id: inv,
            customer: p.customer,
            status: 'paid',
            amount_due: yearly ? 49500 : 5200,
            amount_paid: yearly ? 49500 : 5200,
            currency: 'usd',
            number: `MOCK-${String(n).padStart(4, '0')}`,
            hosted_invoice_url: 'https://stripe.com',
            invoice_pdf: null,
            period_end: now(),
            created: now(),
            parent: { subscription_details: { subscription: id, metadata: {} } },
          } as unknown as Stripe.Invoice);
          await syncSubscription(sql, stripe, config, id);
          await syncInvoice(sql, stripe, inv);
          console.log(`mock: ${p.customer} is now a ${yearly ? 'yearly' : 'monthly'} member`);
        }, 3000);
        return { id: 'cs_mock', url: p.success_url ?? null };
      },
    },
  },
  billingPortal: { sessions: { create: async (p) => ({ url: p.return_url ?? `${SITE}/account` }) } },
  subscriptions: { retrieve: async (id) => subs.get(id)! },
  invoices: { retrieve: async (id) => invoices.get(id)! },
  webhooks: {
    constructEvent: () => {
      throw new Error('mock: webhooks are simulated');
    },
  },
};

// A few sample trades so the feed has something to show.
const sample = [
  ['Nancy Pelosi', 'NVDA', 'Buy', '$1M – $5M', '2026-11-20', '2026-12-01', 'Politician'],
  ['Warren Buffett', 'AAPL', 'Sell', '$250M+', '2026-09-30', '2026-11-14', 'Billionaire'],
  ['Bridgewater Associates', 'MSFT', 'Buy', '$40M', '2026-09-30', '2026-11-13', 'Hedge fund'],
  ['Michael Burry', 'BABA', 'Buy', '$12M', '2026-09-30', '2026-11-14', 'Hedge fund'],
  ['Dan Crenshaw', 'TSLA', 'Sell', '$15K – $50K', '2026-11-25', '2026-12-04', 'Politician'],
  ['ARK Invest', 'PLTR', 'Buy', '$22M', '2026-12-02', '2026-12-03', 'Investment fund'],
];
for (const [name, ticker, action, size, trade_date, filing_date, category] of sample)
  await sql`INSERT INTO trades (id, name, ticker, action, size, trade_date, filing_date, category, raw)
            VALUES (${ticker + trade_date}, ${name}, ${ticker}, ${action}, ${size}, ${trade_date}, ${filing_date}, ${category}, '{}'::jsonb)`;

const app = createApp({ sql, stripe, config, log: console.log });

// Sample profiles, sent the way the data provider does (Dan Crenshaw and ARK Invest have no trade list,
// so their pages show the sample trades above from the feed).
const profiles = [
  JSON.parse(readFileSync(new URL('../examples/profile-nancy-pelosi.json', import.meta.url), 'utf8')),
  { name: 'Dan Crenshaw', pronouns: 'he', party: 'Republican', chamber: 'House', district: 'TX-2', bio: 'Sample profile with only a few fields.' },
  {
    name: 'Warren Buffett',
    category: 'billionaire',
    pronouns: 'he',
    firm: 'Berkshire Hathaway',
    role: 'Chairman and CEO',
    net_worth: { value: 146e9, source: 'Forbes', as_of: '2026-12-01' },
    bio: 'Sample billionaire profile.',
    holdings: [
      { ticker: 'AAPL', company: 'Apple', weight: 28 },
      { ticker: 'AXP', company: 'American Express', weight: 16 },
      { ticker: 'BAC', company: 'Bank of America', weight: 11 },
      { ticker: 'KO', company: 'Coca-Cola', weight: 9 },
      { ticker: 'CVX', company: 'Chevron', weight: 6 },
    ],
    trades: [{ tradeDate: '2026-09-30', filedDate: '2026-11-14', ticker: 'AAPL', company: 'Apple', type: 'sell', description: 'Trimmed 13%', amount: '$250M+' }],
  },
  { name: 'ARK Invest', category: 'investment fund', aliases: ['Cathie Wood'], role: 'Cathie Wood, CEO', aum: { value: 14e9, source: '13F', as_of: '2026-09-30' }, bio: 'Sample fund profile.' },
];
await app.request('/api/profiles', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${config.tradesWebhookSecret}` },
  body: JSON.stringify(profiles),
});

serve({ fetch: app.fetch, port: 8787 }, () => console.log(`mock API on http://localhost:8787 (site ${SITE})`));
