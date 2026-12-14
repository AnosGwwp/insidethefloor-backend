// Crypto swaps through RocketX (https://rocketx.exchange), for the website's /swap page.
//
//   GET  /api/swap/configs                       networks RocketX supports
//   GET  /api/swap/tokens?chainId&keyword&page&perPage
//   GET  /api/swap/quotation?fromToken&fromNetwork&toToken&toNetwork&amount
//   POST /api/swap/swap                          creates the swap; our fee and payout address are added here
//   GET  /api/swap/status?requestId&txId
//   GET  /api/swap/solana/blockhash              a fresh blockhash, for signing a Solana swap
//
// Safety:
// - The RocketX API key never leaves this server. The browser cannot set or change the fee or the payout address.
// - Only through the website (Netlify-signed requests), rate limited per visitor, every parameter checked.
// - We never hold anyone's funds or keys: the visitor signs each swap in their own wallet.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { browserGuard, clientIp, fail, readJson, type AppEnv, type Deps } from '../context.ts';
import { RateLimiter } from '../lib/ratelimit.ts';

const TIMEOUT_MS = 15_000;
const MAX_REPLY = 5_000_000;
const ID = /^[A-Za-z0-9._:-]{1,100}$/;
const TOKEN_ADDRESS = /^[A-Za-z0-9._:-]{0,128}$/;
const ADDRESS = /^[A-Za-z0-9:._-]{20,128}$/;
const AMOUNT = /^\d{1,20}(\.\d{1,18})?$/;
const TX_ID = /^[A-Za-z0-9]{8,200}$/;
const SOLANA_CHAIN = '0x11';

type Upstream = { status: number; body: unknown };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A message RocketX gave for a refused request, safe to show (plain text, short). */
const upstreamMessage = (body: unknown): string => {
  if (!isObj(body)) return '';
  const m = body.err ?? body.error ?? body.message;
  return typeof m === 'string' ? m.replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 200) : '';
};

export function swapRoutes(deps: Deps & { fetch?: typeof fetch }) {
  const { config, log } = deps;
  const rx = config.rocketx;
  const doFetch = deps.fetch ?? fetch;
  const app = new Hono<AppEnv>();
  const reads = new RateLimiter(120, 60_000);
  const swaps = new RateLimiter(20, 10 * 60_000);
  const cache = new Map<string, { until: number; value: Upstream }>();

  app.use('*', browserGuard(deps));
  app.use('*', async (c, next) => {
    if (!rx.apiKey) return fail(c, 503, 'Swaps are not available yet.');
    const wait = reads.hit(clientIp(c));
    if (wait) {
      c.header('Retry-After', String(wait));
      return fail(c, 429, 'Too many requests. Please wait a moment.');
    }
    await next();
  });

  async function rocketx(path: string, body?: unknown): Promise<Upstream> {
    try {
      const res = await doFetch(`${rx.baseUrl}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-api-key': rx.apiKey, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      if (text.length > MAX_REPLY) return { status: 502, body: null };
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, body: parsed };
    } catch (e) {
      log('rocketx', path.split('?')[0], 'unreachable', String(e));
      return { status: 502, body: null };
    }
  }

  const cached = async (key: string, seconds: number, load: () => Promise<Upstream>) => {
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = await load();
    if (value.status === 200 && value.body !== null) {
      if (cache.size > 1000) cache.clear();
      cache.set(key, { until: Date.now() + seconds * 1000, value });
    }
    return value;
  };

  /** Passes RocketX's answer on: its data on success, a short message otherwise. Never its headers. */
  const reply = (c: Context<AppEnv>, r: Upstream) => {
    const message = upstreamMessage(r.body);
    if (r.status >= 500 || r.body === null) return fail(c, 502, 'The exchange is not answering right now. Please try again in a minute.');
    if (r.status === 429) return fail(c, 503, 'The exchange is busy. Please try again in a minute.');
    if (r.status === 401 || r.status === 403) {
      log('rocketx', 'refused our API key', r.status);
      return fail(c, 503, 'Swaps are not available right now.');
    }
    if (r.status >= 400 || (isObj(r.body) && (r.body.err || r.body.error))) return fail(c, 400, message || 'The exchange could not do this swap.');
    return c.json(r.body as object);
  };

  const query = (c: Context<AppEnv>, name: string) => (c.req.query(name) ?? '').trim();

  // With our fee, so the page shows the real figure.
  app.get('/configs', async (c) => {
    const r = await cached('configs', 600, () => rocketx('/v1/configs'));
    if (r.status === 200 && isObj(r.body) && !r.body.err && !r.body.error) return c.json({ ...r.body, feePercent: rx.feePercent });
    return reply(c, r);
  });

  app.get('/tokens', async (c) => {
    const chainId = query(c, 'chainId');
    const keyword = query(c, 'keyword').replace(/[\u0000-\u001f]/g, '').slice(0, 40);
    const page = Math.min(Math.max(Math.floor(Number(query(c, 'page'))) || 1, 1), 1000);
    const perPage = Math.min(Math.max(Math.floor(Number(query(c, 'perPage'))) || 50, 1), 100);
    if (!ID.test(chainId)) return fail(c, 400, 'Pick a network.');
    const params = new URLSearchParams(keyword ? { keyword, chainId } : { chainId, page: String(page), perPage: String(perPage) });
    return reply(c, await cached(`tokens?${params}`, 600, () => rocketx(`/v1/tokens?${params}`)));
  });

  app.get('/quotation', async (c) => {
    const [fromToken, toToken, fromNetwork, toNetwork, amount] = ['fromToken', 'toToken', 'fromNetwork', 'toNetwork', 'amount'].map((n) => query(c, n));
    if (!TOKEN_ADDRESS.test(fromToken) || !TOKEN_ADDRESS.test(toToken) || !ID.test(fromNetwork) || !ID.test(toNetwork))
      return fail(c, 400, 'Pick the coins to swap.');
    if (!AMOUNT.test(amount) || !(Number(amount) > 0)) return fail(c, 400, 'Enter an amount.');
    const params = new URLSearchParams({ fromToken: fromToken || 'undefined', fromNetwork, toToken: toToken || 'undefined', toNetwork, amount });
    return reply(c, await cached(`quotation?${params}`, 15, () => rocketx(`/v1/quotation?${params}`)));
  });

  app.post(
    '/swap',
    bodyLimit({ maxSize: 8 * 1024, onError: (c) => fail(c, 413, 'Request too large.') }),
    async (c) => {
      const wait = swaps.hit(clientIp(c));
      if (wait) {
        c.header('Retry-After', String(wait));
        return fail(c, 429, 'Too many swaps in a short time. Please wait a few minutes.');
      }
      const b = await readJson(c);
      const text = (k: string) => (typeof b[k] === 'string' || typeof b[k] === 'number' ? String(b[k]).trim() : '');
      const fromTokenId = text('fromTokenId');
      const toTokenId = text('toTokenId');
      const amount = text('amount');
      const userAddress = text('userAddress');
      const destinationAddress = text('destinationAddress');
      const exchangeType = text('exchangeType').toUpperCase();
      const fromNetworkType = text('fromNetworkType').toUpperCase();
      const fromChainId = text('fromChainId').toLowerCase();
      const slippage = b.slippage === undefined ? 1 : Number(b.slippage);
      if (!ID.test(fromTokenId) || !ID.test(toTokenId)) return fail(c, 400, 'Pick the coins to swap.');
      if (!AMOUNT.test(amount) || !(Number(amount) > 0)) return fail(c, 400, 'Enter an amount.');
      if (!ADDRESS.test(destinationAddress)) return fail(c, 400, 'Enter the address that should receive the coins.');
      if (userAddress && !ADDRESS.test(userAddress)) return fail(c, 400, 'Connect your wallet again.');
      if (!Number.isFinite(slippage) || slippage < 0.1 || slippage > 5) return fail(c, 400, 'Slippage must be between 0.1% and 5%.');

      // Our fee and payout address come from the server's settings only. RocketX pays DEX-route fees to the
      // referrer address on the source chain; other routes are credited to our API key.
      const referrer = exchangeType === 'DEX' ? (fromNetworkType === 'EVM' ? rx.evmReferrer : fromChainId === SOLANA_CHAIN ? rx.solanaReferrer : '') : '';
      const r = await rocketx('/v1/swap', {
        fee: rx.feePercent,
        fromTokenId,
        toTokenId,
        amount: Number(amount),
        slippage,
        disableEstimate: false,
        ...(referrer ? { referrerAddress: referrer } : {}),
        ...(userAddress ? { userAddress } : {}),
        destinationAddress,
      });
      // The swap must be the one asked for: same coins in and out.
      if (r.status === 200 && isObj(r.body)) {
        const from = isObj(r.body.fromTokenInfo) ? r.body.fromTokenInfo.id : undefined;
        const to = isObj(r.body.toTokenInfo) ? r.body.toTokenInfo.id : undefined;
        if ((from !== undefined && String(from) !== fromTokenId) || (to !== undefined && String(to) !== toTokenId)) {
          log('rocketx', 'swap reply does not match the request', { fromTokenId, toTokenId, from, to });
          return fail(c, 502, 'The exchange answered with a different swap. Nothing was sent; please try again.');
        }
        log('swap', { requestId: r.body.requestId, fromTokenId, toTokenId, amount, exchangeType, referrer: !!referrer });
      }
      return reply(c, r);
    },
  );

  app.get('/status', async (c) => {
    const requestId = query(c, 'requestId');
    const txId = query(c, 'txId');
    if (!ID.test(requestId)) return fail(c, 400, 'Unknown swap.');
    if (txId && !TX_ID.test(txId)) return fail(c, 400, 'Unknown transaction.');
    const params = new URLSearchParams(txId ? { requestId, txId } : { requestId });
    return reply(c, await rocketx(`/v1/status?${params}`));
  });

  // Solana transactions carry a recent blockhash; RocketX's may be a minute old by the time the visitor signs.
  app.get('/solana/blockhash', async (c) => {
    const r = await cached('solana-blockhash', 10, async () => {
      try {
        const res = await doFetch(rx.solanaRpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestBlockhash', params: [{ commitment: 'finalized' }] }),
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const body = (await res.json()) as { result?: { value?: { blockhash?: unknown; lastValidBlockHeight?: unknown } } };
        const v = body.result?.value;
        if (!res.ok || typeof v?.blockhash !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v.blockhash)) return { status: 502, body: null };
        return { status: 200, body: { blockhash: v.blockhash, lastValidBlockHeight: Number(v.lastValidBlockHeight) || null } };
      } catch (e) {
        log('solana rpc unreachable', String(e));
        return { status: 502, body: null };
      }
    });
    return reply(c, r);
  });

  return app;
}
