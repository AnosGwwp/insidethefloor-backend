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
  /** Crypto swaps through RocketX (/api/swap). Empty API key = swaps off. */
  rocketx: {
    apiKey: string;
    baseUrl: string;
    /** Our fee on each swap, in percent (RocketX caps partner fees at 3%). */
    feePercent: number;
    /** Where RocketX pays our share of the fee on DEX routes (an EVM address, a Solana address). */
    evmReferrer: string;
    solanaReferrer: string;
    /** A Solana RPC endpoint, only used to fetch a fresh blockhash before a Solana swap is signed. */
    solanaRpcUrl: string;
  };
  /** Prices for the tokenized stocks on /swap. Works without a key (rate limited); a free Demo key is steadier. */
  coingecko: { apiKey: string; baseUrl: string };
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
    rocketx: {
      apiKey: env.ROCKETX_API_KEY || '',
      baseUrl: (env.ROCKETX_BASE_URL || 'https://api.rocketx.exchange').replace(/\/$/, ''),
      feePercent: env.ROCKETX_FEE_PERCENT === undefined || env.ROCKETX_FEE_PERCENT === '' ? 1 : Number(env.ROCKETX_FEE_PERCENT),
      evmReferrer: (env.ROCKETX_EVM_REFERRER || '').trim(),
      solanaReferrer: (env.ROCKETX_SOLANA_REFERRER || '').trim(),
      solanaRpcUrl: (env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com').trim(),
    },
    coingecko: {
      apiKey: (env.COINGECKO_API_KEY || '').trim(),
      baseUrl: (env.COINGECKO_BASE_URL || 'https://api.coingecko.com/api/v3').replace(/\/$/, ''),
    },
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
  const rx = c.rocketx;
  if (!Number.isFinite(rx.feePercent) || rx.feePercent < 0 || rx.feePercent > 3) missing.push('ROCKETX_FEE_PERCENT (a number from 0 to 3)');
  if (rx.evmReferrer && !/^0x[0-9a-fA-F]{40}$/.test(rx.evmReferrer)) missing.push('ROCKETX_EVM_REFERRER (an 0x… address)');
  if (rx.solanaReferrer && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(rx.solanaReferrer)) missing.push('ROCKETX_SOLANA_REFERRER (a Solana address)');
  for (const [name, url] of [['ROCKETX_BASE_URL', rx.baseUrl], ['SOLANA_RPC_URL', rx.solanaRpcUrl], ['COINGECKO_BASE_URL', c.coingecko.baseUrl]] as const)
    if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) missing.push(`${name} (an https:// address)`);
  return missing;
}
