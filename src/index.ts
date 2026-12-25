// Starts the API: connects to Postgres, applies migrations, listens on PORT.
import { serve } from '@hono/node-server';
import Stripe from 'stripe';
import { createApp } from './app.ts';
import { loadConfig, missingSettings } from './config.ts';
import { connect, migrate } from './db.ts';
import { deleteExpiredSessions } from './lib/sessions.ts';

const config = loadConfig();
const missing = missingSettings(config);
if (missing.length) {
  console.error(`Missing settings in .env: ${missing.join(', ')}`);
  process.exit(1);
}

if (!config.proxySecret)
  console.warn(
    'WARNING: NETLIFY_PROXY_SECRET is not set. Logins also work by calling the API address directly, and the ' +
      'per-visitor login limits can be dodged that way. Set it (and API_SIGNATURE_TOKEN on Netlify) before launch.',
  );

if (config.nowpayments.apiKey && config.nowpayments.sandbox)
  console.warn(
    `NOWPayments TEST MODE (sandbox): no real money. Crypto is offered to ` +
      (config.nowpayments.testEmails.includes('*')
        ? 'EVERYONE (CRYPTO_TEST_EMAILS=*): anyone can get access with test coins. '
        : `CRYPTO_TEST_EMAILS only (${config.nowpayments.testEmails.length} account(s)). `) +
      'Switch back to the live key before launch.',
  );

const sql = connect(config.databaseUrl);
await migrate(sql);

const stripe = new Stripe(config.stripeSecretKey, { maxNetworkRetries: 2, timeout: 20_000 });
const app = createApp({ sql, stripe, config, log: console.log });

const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' }, (info) =>
  console.log(`API listening on :${info.port} (site ${config.siteUrl})`),
);

// Tidy up old sessions once an hour.
const sweep = setInterval(() => deleteExpiredSessions(sql).catch((e) => console.error('session sweep', e)), 3_600_000);

async function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  clearInterval(sweep);
  server.close();
  await sql.end({ timeout: 5 });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
