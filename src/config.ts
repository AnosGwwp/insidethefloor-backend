// All settings come from environment variables (see .env.example).

export type Plan = 'yearly' | 'monthly';

export type Config = {
  port: number;
  databaseUrl: string;
  /** The public website, e.g. https://insidertradingpro.com (Stripe sends people back here). */
  siteUrl: string;
  /** Origins allowed to call the API from a browser (the site, plus any extra). */
  allowedOrigins: string[];
  cookieSecure: boolean;
  sessionDays: number;
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  prices: Record<Plan, string>;
  tradesWebhookSecret: string;
  /** Lets a trusted partner read the active members' emails (GET /api/members/emails). Empty = endpoint off. */
  membersApiSecret: string;
  /**
   * The secret Netlify signs forwarded website requests with (its API_SIGNATURE_TOKEN). When set, logins,
   * accounts and payments only work through the website, and the visitor's IP is taken from Netlify's header.
   */
  proxySecret: string;
};

const list = (s: string | undefined) =>
  (s || '')
    .split(',')
    .map((x) => x.trim().replace(/\/$/, ''))
    .filter(Boolean);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const siteUrl = (env.PUBLIC_SITE_URL || 'http://localhost:3000').replace(/\/$/, '');
  return {
    port: Number(env.PORT) || 8787,
    databaseUrl: env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/insidertradingpro',
    siteUrl,
    allowedOrigins: [...new Set([siteUrl, ...list(env.ALLOWED_ORIGINS)])],
    cookieSecure: env.COOKIE_SECURE !== 'false',
    sessionDays: Number(env.SESSION_DAYS) || 30,
    stripeSecretKey: env.STRIPE_SECRET_KEY || '',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    prices: { yearly: env.STRIPE_PRICE_YEARLY || '', monthly: env.STRIPE_PRICE_MONTHLY || '' },
    tradesWebhookSecret: env.TRADES_WEBHOOK_SECRET || '',
    membersApiSecret: env.MEMBERS_API_SECRET || '',
    proxySecret: env.NETLIFY_PROXY_SECRET || '',
  };
}

/** Lists required settings that are missing, so the server can refuse to start half-configured. */
export function missingSettings(c: Config): string[] {
  const missing: string[] = [];
  if (!c.stripeSecretKey) missing.push('STRIPE_SECRET_KEY');
  if (!c.stripeWebhookSecret) missing.push('STRIPE_WEBHOOK_SECRET');
  if (!c.prices.yearly) missing.push('STRIPE_PRICE_YEARLY');
  if (!c.prices.monthly) missing.push('STRIPE_PRICE_MONTHLY');
  if (!c.tradesWebhookSecret) missing.push('TRADES_WEBHOOK_SECRET');
  if (c.tradesWebhookSecret && c.tradesWebhookSecret.length < 24) missing.push('TRADES_WEBHOOK_SECRET (min 24 characters)');
  // Optional, but if set it guards customer emails, so it must be long and different from the trade token.
  if (c.membersApiSecret && c.membersApiSecret.length < 24) missing.push('MEMBERS_API_SECRET (min 24 characters)');
  if (c.membersApiSecret && c.membersApiSecret === c.tradesWebhookSecret)
    missing.push('MEMBERS_API_SECRET (must differ from TRADES_WEBHOOK_SECRET)');
  if (c.proxySecret && c.proxySecret.length < 32) missing.push('NETLIFY_PROXY_SECRET (min 32 characters)');
  if (c.proxySecret && (c.proxySecret === c.tradesWebhookSecret || c.proxySecret === c.membersApiSecret))
    missing.push('NETLIFY_PROXY_SECRET (must differ from the other secrets)');
  return missing;
}
