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
  /** Crypto payments through NOWPayments (/api/billing/crypto). Empty API key = crypto payments off. */
  nowpayments: {
    apiKey: string;
    /** From the NOWPayments dashboard (Settings → Payments → IPN); signs the payment notifications. */
    ipnSecret: string;
    /** This API's public address for notifications, e.g. https://api.example.com/api/nowpayments/ipn */
    ipnUrl: string;
    baseUrl: string;
    /** True when baseUrl is NOWPayments' sandbox (test payments, no real money). */
    sandbox: boolean;
    /** CRYPTO_TEST_EMAILS: when set, only these accounts are offered crypto; `*` means everyone. In the
     * sandbox crypto is offered to nobody else, because a test payment gives real access here. */
    testEmails: string[];
    /** What each plan costs in US dollars when paid with crypto (one period, no automatic renewal). */
    prices: Record<Plan, number>;
  };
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
    nowpayments: {
      apiKey: (env.NOWPAYMENTS_API_KEY || '').trim(),
      ipnSecret: (env.NOWPAYMENTS_IPN_SECRET || '').trim(),
      ipnUrl: (env.NOWPAYMENTS_IPN_URL || '').trim(),
      baseUrl: (env.NOWPAYMENTS_BASE_URL || 'https://api.nowpayments.io').replace(/\/$/, ''),
      sandbox: /^https:\/\/api-sandbox\.nowpayments\.io(\/|$)/i.test((env.NOWPAYMENTS_BASE_URL || '').trim()),
      testEmails: list(env.CRYPTO_TEST_EMAILS).map((e) => e.toLowerCase()),
      prices: {
        yearly: env.CRYPTO_PRICE_YEARLY_USD ? Number(env.CRYPTO_PRICE_YEARLY_USD) : 495,
        monthly: env.CRYPTO_PRICE_MONTHLY_USD ? Number(env.CRYPTO_PRICE_MONTHLY_USD) : 52,
      },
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
  const np = c.nowpayments;
  if (np.apiKey) {
    if (!np.ipnSecret) missing.push('NOWPAYMENTS_IPN_SECRET (needed when NOWPAYMENTS_API_KEY is set)');
    if (!np.ipnUrl) missing.push('NOWPAYMENTS_IPN_URL (needed when NOWPAYMENTS_API_KEY is set)');
  }
  for (const [name, n] of [['CRYPTO_PRICE_YEARLY_USD', np.prices.yearly], ['CRYPTO_PRICE_MONTHLY_USD', np.prices.monthly]] as const)
    if (!Number.isFinite(n) || n < 1 || n > 100_000) missing.push(`${name} (a dollar amount)`);
  for (const [name, url] of [
    ['ROCKETX_BASE_URL', rx.baseUrl],
    ['SOLANA_RPC_URL', rx.solanaRpcUrl],
    ['COINGECKO_BASE_URL', c.coingecko.baseUrl],
    ['NOWPAYMENTS_BASE_URL', np.baseUrl],
    ...(np.ipnUrl ? ([['NOWPAYMENTS_IPN_URL', np.ipnUrl]] as const) : []),
  ] as const)
    if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) missing.push(`${name} (an https:// address)`);
  return missing;
}
