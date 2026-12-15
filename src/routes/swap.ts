// Crypto swaps through RocketX (https://rocketx.exchange), for the website's /swap page.
//
//   GET  /api/swap/configs                       networks RocketX supports
//   GET  /api/swap/tokens?chainId&keyword&page&perPage
//   GET  /api/swap/quotation?fromToken&fromNetwork&toToken&toNetwork&amount
//   POST /api/swap/swap                          creates the swap; our fee and payout address are added here
//   GET  /api/swap/status?requestId&txId
//   GET  /api/swap/solana/blockhash              a fresh blockhash, for signing a Solana swap
//   GET  /api/swap/balance?network&address&token  what a wallet holds of one coin (EVM chains and Solana)
//   GET  /api/swap/stocks                        tokenized stocks (xStocks on Solana): prices, who holds them
//
// Safety:
// - The RocketX API key never leaves this server. The browser cannot set or change the fee or the payout address.
// - Only through the website (Netlify-signed requests), rate limited per visitor, every parameter checked.
// - We never hold anyone's funds or keys: the visitor signs each swap in their own wallet.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { browserGuard, clientIp, fail, readJson, type AppEnv, type Deps } from '../context.ts';
import { RateLimiter } from '../lib/ratelimit.ts';
import { balancesCall, MULTICALL3, readBalances } from '../lib/multicall.ts';
import { buildStocks, type Stock } from '../lib/stocks.ts';

const TIMEOUT_MS = 15_000;
const MAX_REPLY = 5_000_000;
const ID = /^[A-Za-z0-9._:-]{1,100}$/;
// RocketX network ids are names such as "ethereum", "Base Chain" or "Manta Network (EVM)".
const NETWORK = /^[A-Za-z0-9._:()-](?:[A-Za-z0-9._:() -]{0,98}[A-Za-z0-9._:()-])?$/;
const TOKEN_ADDRESS = /^[A-Za-z0-9._:-]{0,128}$/;
const ADDRESS = /^[A-Za-z0-9:._-]{20,128}$/;
const AMOUNT = /^\d{1,20}(\.\d{1,18})?$/;
const TX_ID = /^[A-Za-z0-9]{8,200}$/;
const SOLANA_CHAIN = '0x11';
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOL_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// Kept back when "Max" is a chain's own coin, so the visitor can still pay the network fee.
const EVM_GAS_UNITS = 1_000_000n; // × the current gas price: several times what a swap costs
const SOL_RESERVE = 10_000_000n; // 0.01 SOL: fees plus rent for new token accounts
// The stock list is rebuilt every 10 minutes; if a rebuild fails, the last good one is served for up to 6 hours.
const STOCKS_FRESH_MS = 10 * 60_000;
const STOCKS_STALE_MS = 6 * 3_600_000;
// EVM chains whose popular coins we check for "Your coins" (all have Multicall3 at the usual address).
const HOLDING_CHAINS = new Set(['0x1', '0x38', '0x89', '0xa', '0xa4b1', '0xa86a', '0x2105', '0xe708', '0x64']);
// Public nodes we fall back on when the one in RocketX's settings fails (some there have shut down).
const BACKUP_RPC: Record<string, string> = {
  '0x1': 'https://ethereum-rpc.publicnode.com',
  '0x38': 'https://bsc-rpc.publicnode.com',
  '0x89': 'https://polygon-bor-rpc.publicnode.com',
  '0xa': 'https://optimism-rpc.publicnode.com',
  '0xa4b1': 'https://arbitrum-one-rpc.publicnode.com',
  '0xa86a': 'https://avalanche-c-chain-rpc.publicnode.com',
  '0x2105': 'https://base-rpc.publicnode.com',
  '0xe708': 'https://linea-rpc.publicnode.com',
  '0x64': 'https://gnosis-rpc.publicnode.com',
};
const SPL_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']; // xStocks use Token-2022
const COIN_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const TOKEN_FIELDS = ['id', 'token_name', 'token_symbol', 'coin_id', 'icon_url', 'is_native_token', 'contract_address', 'token_decimals', 'chainId', 'network_id', 'walletless_enabled', 'buy_enabled', 'sell_enabled'];

type Upstream = { status: number; body: unknown };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A message RocketX gave for a refused request, safe to show (plain text, short). */
/** A node address from RocketX's network list, only if it is a public https host (never an internal one). */
export function safeRpcUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 300) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return null; // a name, not an IP address
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) return null;
  return u.toString();
}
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

  // ---- tokenized stocks ----
  type StockList = { stocks: Stock[]; updatedAt: string };
  let stockList: { at: number; value: StockList } | null = null;
  let stockLoad: Promise<StockList | null> | null = null;
  let stockTried = 0; // after a failed rebuild, wait a minute before the next try

  async function coingeckoXStocks(): Promise<unknown[] | null> {
    const cg = config.coingecko;
    const params = new URLSearchParams({
      vs_currency: 'usd',
      category: 'xstocks-ecosystem',
      order: 'volume_desc',
      per_page: '250',
      page: '1',
      sparkline: 'true',
      price_change_percentage: '24h,7d',
    });
    try {
      const res = await doFetch(`${cg.baseUrl}/coins/markets?${params}`, {
        headers: { accept: 'application/json', ...(cg.apiKey ? { 'x-cg-demo-api-key': cg.apiKey } : {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok || text.length > MAX_REPLY) {
        log('coingecko', 'refused', res.status);
        return null;
      }
      const body = JSON.parse(text) as unknown;
      return Array.isArray(body) ? body : null;
    } catch (e) {
      log('coingecko', 'unreachable', String(e));
      return null;
    }
  }

  async function loadStocks(): Promise<StockList | null> {
    const [tokens, coins, profiles] = await Promise.all([
      cached('tokens:xstocks', 6 * 3600, () => rocketx(`/v1/tokens?${new URLSearchParams({ keyword: 'xStock', chainId: SOLANA_CHAIN })}`)),
      coingeckoXStocks(),
      // Only what each public profile page shows: its top holding and its first open bet.
      deps.sql<{ slug: string; name: string; category: string; top: string | null; bet: string | null }[]>`
        SELECT slug, name, category, data->'holdings'->0->>'ticker' AS top, data->'positions'->0->>'ticker' AS bet FROM profiles`.catch((e) => {
        log('stocks', 'profiles unavailable', String(e));
        return [];
      }),
    ]);
    const list = tokens.status === 200 ? (Array.isArray(tokens.body) ? tokens.body : isObj(tokens.body) ? (tokens.body.tokens ?? tokens.body.data ?? tokens.body.result) : null) : null;
    if (!Array.isArray(list) || !coins) return null;
    const stocks = buildStocks(
      list,
      coins,
      profiles.map((p) => ({ slug: p.slug, name: p.name, category: p.category, tickers: [p.top, p.bet] })),
    );
    return stocks.length ? { stocks, updatedAt: new Date().toISOString() } : null;
  }

  app.get('/stocks', async (c) => {
    const now = Date.now();
    if ((!stockList || now - stockList.at > STOCKS_FRESH_MS) && (stockLoad || now - stockTried > 60_000)) {
      stockTried = now;
      const load = (stockLoad ??= loadStocks()
        .catch((e) => {
          log('stocks', 'rebuild failed', String(e));
          return null;
        })
        .then((v) => {
          if (v) stockList = { at: Date.now(), value: v };
          return v;
        })
        .finally(() => {
          stockLoad = null;
        }));
      // With a usable older list, answer with it now; the refresh finishes in the background.
      if (!stockList || now - stockList.at > STOCKS_STALE_MS) await load;
    }
    if (!stockList || Date.now() - stockList.at > STOCKS_STALE_MS) return fail(c, 502, 'Stock prices are not available right now. Please try again in a minute.');
    c.header('Cache-Control', 'public, max-age=120');
    return c.json(stockList.value);
  });

  app.get('/quotation', async (c) => {
    const [fromToken, toToken, fromNetwork, toNetwork, amount] = ['fromToken', 'toToken', 'fromNetwork', 'toNetwork', 'amount'].map((n) => query(c, n));
    if (!TOKEN_ADDRESS.test(fromToken) || !TOKEN_ADDRESS.test(toToken) || !NETWORK.test(fromNetwork) || !NETWORK.test(toNetwork))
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

  /** One JSON-RPC call to a chain node. Null if the node fails or answers with an error. */
  async function rpc(url: string, method: string, params: unknown[]): Promise<unknown> {
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      const text = await res.text();
      if (!res.ok || text.length > 2_000_000) return null;
      const body = JSON.parse(text) as { result?: unknown; error?: unknown };
      return body.error || body.result === undefined ? null : body.result;
    } catch {
      return null;
    }
  }
  /** Nodes for an EVM chain: RocketX's (if it is a public https host), then our backup. */
  const evmNodes = (net: Record<string, unknown>) =>
    [...new Set([safeRpcUrl(net.rpc_url), BACKUP_RPC[String(net.chainId ?? '').toLowerCase()] ?? null].filter((u): u is string => !!u))];
  /** The same call on each node in turn, until one answers. */
  async function rpcAny(urls: string[], method: string, params: unknown[]): Promise<unknown> {
    for (const url of urls) {
      const r = await rpc(url, method, params);
      if (r !== null) return r;
    }
    return null;
  }
  const hexInt = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null);

  // What a wallet holds of one coin, read from the chain (RocketX's node for EVM chains, ours for Solana).
  // Amounts are whole base units as strings; `reserve` is what to keep back for network fees.
  app.get('/balance', async (c) => {
    const network = query(c, 'network');
    const address = query(c, 'address');
    const token = query(c, 'token');
    if (!NETWORK.test(network)) return fail(c, 400, 'Pick a network.');
    const conf = await cached('configs', 600, () => rocketx('/v1/configs'));
    const nets = isObj(conf.body) && Array.isArray(conf.body.supported_network) ? (conf.body.supported_network as unknown[]) : [];
    const net = nets.find((n): n is Record<string, unknown> => isObj(n) && n.id === network);
    if (!net) return fail(c, 400, 'Pick a network.');
    const type = String(net.type ?? '').toUpperCase();
    const isSol = String(net.chainId ?? '').toLowerCase() === SOLANA_CHAIN;
    if (type !== 'EVM' && !isSol) return fail(c, 400, 'Balances are shown for EVM chains and Solana only.');
    if (type === 'EVM' ? !EVM_ADDRESS.test(address) || (token && !EVM_ADDRESS.test(token)) : !SOL_ADDRESS.test(address) || (token && !SOL_ADDRESS.test(token)))
      return fail(c, 400, 'Not a valid address.');
    const nodes = isSol ? [rx.solanaRpcUrl] : evmNodes(net);
    const url = nodes[0];
    if (!url) return fail(c, 400, 'Balances are not available on this network.');

    const r = await cached(`balance:${network}:${address.toLowerCase()}:${token.toLowerCase()}`, 15, async (): Promise<Upstream> => {
      const ok = (balance: bigint, decimals: number, reserve?: bigint) => ({
        status: 200,
        body: { balance: balance.toString(), decimals, ...(reserve !== undefined ? { reserve: reserve.toString() } : {}) },
      });
      const none = { status: 502, body: null };
      if (isSol) {
        if (!token) {
          const v = await rpc(url, 'getBalance', [address, { commitment: 'confirmed' }]);
          const lamports = isObj(v) && typeof v.value === 'number' ? BigInt(Math.trunc(v.value)) : null;
          return lamports === null ? none : ok(lamports, 9, SOL_RESERVE);
        }
        const v = await rpc(url, 'getTokenAccountsByOwner', [address, { mint: token }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
        if (!isObj(v) || !Array.isArray(v.value)) return none;
        let total = 0n;
        let decimals: number | null = null;
        for (const acc of v.value as any[]) {
          const amt = acc?.account?.data?.parsed?.info?.tokenAmount;
          if (typeof amt?.amount === 'string' && /^\d{1,40}$/.test(amt.amount)) total += BigInt(amt.amount);
          if (typeof amt?.decimals === 'number') decimals = amt.decimals;
        }
        if (decimals === null) {
          const supply = await rpc(url, 'getTokenSupply', [token]);
          decimals = isObj(supply) && isObj(supply.value) && typeof supply.value.decimals === 'number' ? supply.value.decimals : null;
        }
        return decimals === null ? none : ok(total, decimals);
      }
      if (!token) {
        const [bal, price] = await Promise.all([rpcAny(nodes, 'eth_getBalance', [address, 'latest']), rpcAny(nodes, 'eth_gasPrice', [])]);
        const wei = hexInt(bal);
        const gas = hexInt(price) ?? 0n;
        return wei === null ? none : ok(wei, 18, gas * EVM_GAS_UNITS);
      }
      const owner = address.slice(2).toLowerCase().padStart(64, '0');
      const [bal, dec] = await Promise.all([
        rpcAny(nodes, 'eth_call', [{ to: token, data: '0x70a08231' + owner }, 'latest']),
        rpcAny(nodes, 'eth_call', [{ to: token, data: '0x313ce567' }, 'latest']),
      ]);
      const units = hexInt(bal);
      const decimals = hexInt(dec);
      return units === null || decimals === null || decimals > 77n ? none : ok(units, Number(decimals));
    });
    if (r.status !== 200) return fail(c, 502, 'Could not read the balance right now.');
    return c.json(r.body as object);
  });

  // ---- what a wallet holds, for "Your coins" at the top of the coin list ----
  const holdingReads = new RateLimiter(15, 60_000);
  const prices = new Map<string, { usd: number; until: number }>();

  const tokenList = (body: unknown): Record<string, unknown>[] => {
    const a = Array.isArray(body) ? body : isObj(body) ? (body.tokens ?? body.data ?? body.result) : null;
    return Array.isArray(a) ? a.filter(isObj) : [];
  };
  /** RocketX's first page of coins on a chain: the same request, and cache, as the coin list in the browser. */
  const popularTokens = async (chainId: string) => {
    const params = new URLSearchParams({ chainId, page: '1', perPage: '100' });
    const r = await cached(`tokens?${params}`, 600, () => rocketx(`/v1/tokens?${params}`));
    return r.status === 200 ? tokenList(r.body) : [];
  };
  const pickFields = (t: Record<string, unknown>) => Object.fromEntries(TOKEN_FIELDS.filter((k) => k in t).map((k) => [k, t[k]]));
  const decimalsOf = (t: Record<string, unknown>) => {
    const d = Number(t.token_decimals);
    return Number.isInteger(d) && d >= 0 && d <= 36 ? d : null;
  };

  type Holding = { network: string; chainId: string; token: Record<string, unknown>; balance: string; decimals: number; usd: number | null };

  async function evmHoldings(nets: Record<string, unknown>[], owner: string): Promise<{ list: Holding[]; partial: boolean }> {
    let partial = false;
    const chains = nets.filter((n) => String(n.type ?? '').toUpperCase() === 'EVM' && HOLDING_CHAINS.has(String(n.chainId ?? '').toLowerCase()));
    const found = await Promise.all(
      chains.map(async (net): Promise<Holding[]> => {
        const nodes = evmNodes(net);
        if (!nodes.length) return [];
        const chainId = String(net.chainId);
        const tokens = await popularTokens(chainId);
        const native = tokens.find((t) => t.is_native_token) ?? null;
        const seen = new Set<string>();
        const erc20 = tokens.filter((t) => {
          const a = String(t.contract_address ?? '').toLowerCase();
          if (t.is_native_token || !EVM_ADDRESS.test(a) || /^0x(0{40}|e{40})$/.test(a) || seen.has(a)) return false;
          seen.add(a);
          return decimalsOf(t) !== null;
        }).slice(0, 120);
        const asked = [...(native ? [null] : []), ...erc20.map((t) => String(t.contract_address))];
        if (!asked.length) return [];
        const call = [{ to: MULTICALL3, data: balancesCall(owner, asked) }, 'latest'];
        let values: (bigint | null)[] | null = null;
        for (const url of nodes) {
          const reply = await rpc(url, 'eth_call', call);
          values = typeof reply === 'string' ? readBalances(reply, asked.length) : null;
          if (values) break;
        }
        if (!values) {
          log('holdings', String(net.id), 'no node answered');
          partial = true;
          return [];
        }
        const out: Holding[] = [];
        values.forEach((v, i) => {
          if (!v) return;
          const t = native ? (i === 0 ? native : erc20[i - 1]!) : erc20[i]!;
          const decimals = t === native ? 18 : decimalsOf(t)!;
          out.push({ network: String(net.id), chainId, token: pickFields(t), balance: v.toString(), decimals, usd: null });
        });
        return out;
      }),
    );
    return { list: found.flat(), partial };
  }

  async function solanaHoldings(nets: Record<string, unknown>[], owner: string): Promise<{ list: Holding[]; partial: boolean }> {
    const net = nets.find((n) => String(n.chainId ?? '').toLowerCase() === SOLANA_CHAIN);
    if (!net) return { list: [], partial: false };
    const [sol, ...accounts] = await Promise.all([
      rpc(rx.solanaRpcUrl, 'getBalance', [owner, { commitment: 'confirmed' }]),
      ...SPL_PROGRAMS.map((programId) => rpc(rx.solanaRpcUrl, 'getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }])),
    ]);
    const partial = sol === null || accounts.some((a) => a === null);
    const byMint = new Map<string, { units: bigint; decimals: number }>();
    for (const a of accounts) {
      if (!isObj(a) || !Array.isArray(a.value)) continue;
      for (const acc of a.value as any[]) {
        const info = acc?.account?.data?.parsed?.info;
        const amt = info?.tokenAmount;
        if (typeof info?.mint !== 'string' || !SOL_ADDRESS.test(info.mint) || typeof amt?.amount !== 'string' || !/^\d{1,40}$/.test(amt.amount)) continue;
        if (typeof amt.decimals !== 'number' || amt.decimals < 0 || amt.decimals > 36) continue;
        const units = BigInt(amt.amount);
        if (!units) continue;
        const prev = byMint.get(info.mint);
        byMint.set(info.mint, { units: (prev?.units ?? 0n) + units, decimals: amt.decimals });
      }
    }
    const chainId = String(net.chainId);
    const popular = await popularTokens(chainId);
    const known = new Map<string, Record<string, unknown>>();
    const xs = await cached('tokens:xstocks', 6 * 3600, () => rocketx(`/v1/tokens?${new URLSearchParams({ keyword: 'xStock', chainId: SOLANA_CHAIN })}`));
    for (const t of [...popular, ...(xs.status === 200 ? tokenList(xs.body) : [])]) if (typeof t.contract_address === 'string') known.set(t.contract_address, t);
    // Coins RocketX lists beyond its first page: look the address up (a few per wallet; cached like the coin search).
    const unknown = [...byMint.keys()].filter((m) => !known.has(m)).slice(0, 8);
    await Promise.all(
      unknown.map(async (mint) => {
        const params = new URLSearchParams({ keyword: mint, chainId });
        const r = await cached(`tokens?${params}`, 600, () => rocketx(`/v1/tokens?${params}`));
        const t = r.status === 200 ? tokenList(r.body).find((x) => x.contract_address === mint) : undefined;
        if (t) known.set(mint, t);
      }),
    );
    const list: Holding[] = [];
    const lamports = isObj(sol) && typeof sol.value === 'number' ? BigInt(Math.trunc(sol.value)) : 0n;
    const native = popular.find((t) => t.is_native_token);
    if (lamports > 0n && native) list.push({ network: String(net.id), chainId, token: pickFields(native), balance: lamports.toString(), decimals: 9, usd: null });
    for (const [mint, h] of byMint) {
      const t = known.get(mint);
      if (t && !t.is_native_token) list.push({ network: String(net.id), chainId, token: pickFields(t), balance: h.units.toString(), decimals: h.decimals, usd: null });
    }
    return { list, partial };
  }

  /** Dollar prices by CoinGecko id, kept two minutes. Missing ids are left out. */
  async function usdPrices(ids: string[]): Promise<Map<string, number>> {
    const now = Date.now();
    const want = [...new Set(ids.filter((id) => COIN_ID.test(id)))];
    const missing = want.filter((id) => (prices.get(id)?.until ?? 0) <= now).slice(0, 200);
    if (missing.length) {
      const cg = config.coingecko;
      try {
        const res = await doFetch(`${cg.baseUrl}/simple/price?${new URLSearchParams({ ids: missing.join(','), vs_currencies: 'usd' })}`, {
          headers: { accept: 'application/json', ...(cg.apiKey ? { 'x-cg-demo-api-key': cg.apiKey } : {}) },
          redirect: 'error',
          signal: AbortSignal.timeout(8_000),
        });
        const text = await res.text();
        const body = res.ok && text.length < 1_000_000 ? (JSON.parse(text) as unknown) : null;
        if (isObj(body)) {
          if (prices.size > 5000) prices.clear();
          for (const id of missing) {
            const v = isObj(body[id]) ? Number((body[id] as Record<string, unknown>).usd) : NaN;
            if (Number.isFinite(v) && v >= 0) prices.set(id, { usd: v, until: now + 120_000 });
          }
        } else log('coingecko', 'prices refused', res.status);
      } catch (e) {
        log('coingecko', 'prices unreachable', String(e));
      }
    }
    return new Map(want.flatMap((id) => (prices.has(id) ? [[id, prices.get(id)!.usd] as [string, number]] : [])));
  }

  app.get('/holdings', async (c) => {
    const address = query(c, 'address');
    const evm = EVM_ADDRESS.test(address);
    if (!evm && !SOL_ADDRESS.test(address)) return fail(c, 400, 'Not a valid address.');
    const wait = holdingReads.hit(clientIp(c));
    if (wait) {
      c.header('Retry-After', String(wait));
      return fail(c, 429, 'Too many requests. Please wait a moment.');
    }
    const r = await cached(`holdings:${evm ? address.toLowerCase() : address}`, 30, async (): Promise<Upstream> => {
      const conf = await cached('configs', 600, () => rocketx('/v1/configs'));
      const nets = (isObj(conf.body) && Array.isArray(conf.body.supported_network) ? (conf.body.supported_network as unknown[]) : []).filter(isObj);
      if (!nets.length) return { status: 502, body: null };
      const { list, partial } = evm ? await evmHoldings(nets, address) : await solanaHoldings(nets, address);
      const stockPrice = new Map((stockList?.value.stocks ?? []).map((s) => [s.token.contract_address, s.price]));
      const usd = await usdPrices(list.map((h) => String(h.token.coin_id ?? '')));
      for (const h of list) {
        const price = stockPrice.get(String(h.token.contract_address ?? '')) ?? usd.get(String(h.token.coin_id ?? ''));
        if (price === undefined) continue;
        const amount = Number(h.balance) / 10 ** h.decimals;
        h.usd = Math.round(amount * price * 100) / 100;
      }
      list.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1));
      return { status: 200, body: { holdings: list.slice(0, 80), partial } };
    });
    if (r.status !== 200) return fail(c, 502, 'Could not read your wallet right now.');
    return c.json(r.body as object);
  });

  return app;
}
