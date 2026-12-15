// Crypto swaps through RocketX: the API key, fee and payout address stay on the server; requests are checked.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig, missingSettings } from '../src/config.ts';
import { MULTICALL3 } from '../src/lib/multicall.ts';
import { safeRpcUrl } from '../src/routes/swap.ts';
import { browser, setup } from './helpers.ts';

const KEY = 'rx-test-key-0123456789';
const EVM_REF = '0x' + 'ab'.repeat(20);
const SOL_REF = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const USER = '0x' + '12'.repeat(20);
const NVDA_MINT = 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh';
const SPAM_MINT = 'Spam1111111111111111111111111111111111111111';

/** aggregate3's reply: (bool success, bytes data)[]; null for a failed call. */
function multicallReply(values: (bigint | null)[]) {
  const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, '0');
  const n = values.length;
  let out = '0x' + w(0x20) + w(n);
  for (let i = 0; i < n; i++) out += w(n * 32 + i * 128);
  for (const v of values) out += v === null ? w(0) + w(0x40) + w(0) + w(0) : w(1) + w(0x40) + w(32) + w(v);
  return out;
}

type Call = { url: string; method: string; headers: Record<string, string>; body: any };
let t: Awaited<ReturnType<typeof setup>>;
let calls: Call[] = [];
let cgDown = false;
let swapReply: (body: any) => { status: number; body: unknown } = (body) => ({
  status: 200,
  body: { requestId: 'req-1', fromTokenInfo: { id: body.fromTokenId }, toTokenInfo: { id: body.toTokenId }, exchangeInfo: { exchange_type: 'DEX' }, swap: { depositAddress: '0x' + 'cd'.repeat(20), tx: { data: '0xdeadbeef', value: '0' } } },
});

const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ url, method: init?.method ?? 'GET', headers, body });
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', 'set-cookie': 'upstream=1' } });
  if (url.startsWith('https://solana.test')) {
    if (body?.method === 'getBalance') return json(200, { result: { value: 2_500_000_000 } });
    const tokenAccount = (mint: string, amount: string, decimals: number) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } } });
    if (body?.method === 'getTokenAccountsByOwner' && body.params[1]?.programId?.startsWith('Tokenz'))
      return json(200, { result: { value: [tokenAccount(NVDA_MINT, '50000000', 8)] } });
    if (body?.method === 'getTokenAccountsByOwner' && body.params[1]?.programId)
      return json(200, { result: { value: [tokenAccount('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '3000000', 6), tokenAccount(SPAM_MINT, '999', 0), tokenAccount('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '0', 6)] } });
    if (body?.method === 'getTokenAccountsByOwner')
      return json(200, { result: { value: [1, 2].map((n) => ({ account: { data: { parsed: { info: { tokenAmount: { amount: String(n * 1_000_000), decimals: 6 } } } } } })) } });
    return json(200, { result: { value: { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 99 } } });
  }
  if (url.startsWith('https://dead.test')) return new Response('down', { status: 503 });
  if (url.startsWith('https://eth.test') || url.startsWith('https://polygon-bor-rpc.publicnode.com')) {
    if (body?.method === 'eth_getBalance') return json(200, { result: '0xde0b6b3a7640000' }); // 1 ETH
    if (body?.method === 'eth_gasPrice') return json(200, { result: '0x3b9aca00' }); // 1 gwei
    if (body?.method === 'eth_call' && body.params[0].to === MULTICALL3) {
      const n = Number(BigInt('0x' + body.params[0].data.slice(10 + 64, 10 + 128)));
      return json(200, { result: multicallReply(Array.from({ length: n }, (_, i) => (i === 0 ? 2n * 10n ** 18n : i === 1 ? 5_000_000n : i === 2 ? null : 0n))) });
    }
    if (body?.method === 'eth_call') return json(200, { result: body.params[0].data === '0x313ce567' ? '0x6' : '0x' + (123_450_000n).toString(16).padStart(64, '0') });
    return json(200, { error: { message: 'no' } });
  }
  if (url.startsWith('https://cg.test/api/v3/simple/price')) return json(200, { ethereum: { usd: 3000 }, 'usd-coin': { usd: 1 }, solana: { usd: 150 }, 'dai': { usd: 'x' } });
  if (url.startsWith('https://cg.test/')) {
    if (cgDown) return json(429, { status: { error_code: 429 } });
    return json(200, [
      { id: 'nvidia-xstock', name: 'NVIDIA xStock', current_price: 121.5, price_change_percentage_24h_in_currency: -2.904, price_change_percentage_7d_in_currency: -6.78, total_volume: 6_700_000.4, image: 'https://cg.test/nvda.png', sparkline_in_7d: { price: Array.from({ length: 168 }, (_, i) => 120 + (i % 5)) } },
      { id: 'apple-xstock', name: 'Apple xStock', current_price: 331, price_change_percentage_24h_in_currency: 0.5, total_volume: 7_400_000 },
      { id: 'fake-xstock', name: 'Fake xStock', current_price: 1, total_volume: 9_999_999 },
      { id: 'nothere-xstock', name: 'Not on RocketX xStock', current_price: 5, total_volume: 8_000_000 },
    ]);
  }
  const path = new URL(url).pathname;
  if (path === '/v1/tokens' && url.includes('keyword=xStock'))
    return json(200, [
      { id: 40, token_symbol: 'NVDAX', token_name: 'NVIDIA xStock', coin_id: 'nvidia-xstock', enabled: 1, buy_enabled: 1, contract_address: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', token_decimals: 8, icon_url: 'javascript:alert(1)' },
      { id: 41, token_symbol: 'AAPLX', token_name: 'Apple xStock', coin_id: 'apple-xstock', enabled: 1, buy_enabled: 1, contract_address: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp', token_decimals: 8 },
      { id: 42, token_symbol: 'FAKEX', token_name: 'Fake xStock', coin_id: 'fake-xstock', enabled: 1, contract_address: 'So11111111111111111111111111111111111111112', token_decimals: 8 },
    ]);
  if (path === '/v1/configs')
    return json(200, {
      supported_network: [
        { id: 'ethereum', chainId: '0x1', type: 'EVM', rpc_url: 'https://eth.test/rpc' },
        { id: 'solana', chainId: '0x11', type: 'SOLANA', rpc_url: 'https://elsewhere.test/rpc' },
        { id: 'sneaky', chainId: '0x99', type: 'EVM', rpc_url: 'https://127.0.0.1/rpc' },
        { id: 'BTC', chainId: 'bitcoin', type: 'BITCOIN', rpc_url: null },
        { id: 'Base Chain', chainId: '0x2105', type: 'EVM', rpc_url: 'https://eth.test/base' },
        { id: 'polygon', chainId: '0x89', type: 'EVM', rpc_url: 'https://dead.test/rpc' },
      ],
    });
  if (path === '/v1/tokens' && url.includes('chainId=0x1&page=1'))
    return json(200, [
      { id: 1, token_symbol: 'ETH', is_native_token: 1, coin_id: 'ethereum', contract_address: '0x0000000000000000000000000000000000000000', token_decimals: 18, score: 9 },
      { id: 2, token_symbol: 'USDC', coin_id: 'usd-coin', contract_address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', token_decimals: 6 },
      { id: 3, token_symbol: 'DAI', coin_id: 'dai', contract_address: '0x6b175474e89094c44da98b954eedeac495271d0f', token_decimals: 18 },
      { id: 4, token_symbol: 'ODD', contract_address: 'not-an-address', token_decimals: 18 },
    ]);
  if (path === '/v1/tokens' && url.includes('chainId=0x11&page=1'))
    return json(200, [
      { id: 10, token_symbol: 'SOL', is_native_token: 1, coin_id: 'solana', contract_address: '', token_decimals: 9 },
      { id: 11, token_symbol: 'USDC', coin_id: 'usd-coin', contract_address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', token_decimals: 6 },
    ]);
  if (path === '/v1/tokens') return json(200, [{ id: 7, token_symbol: 'USDC' }]);
  if (path === '/v1/quotation') return json(200, { quotes: [{ fromAmount: 1, toAmount: 2 }] });
  if (path === '/v1/swap') {
    const r = swapReply(body);
    return json(r.status, r.body);
  }
  if (path === '/v1/status') return json(200, { status: 'completed' });
  return json(404, { err: 'nope' });
};

const env = {
  ROCKETX_API_KEY: KEY,
  ROCKETX_EVM_REFERRER: EVM_REF,
  ROCKETX_SOLANA_REFERRER: SOL_REF,
  ROCKETX_BASE_URL: 'https://rocketx.test',
  SOLANA_RPC_URL: 'https://solana.test/rpc',
  COINGECKO_BASE_URL: 'https://cg.test/api/v3',
};
let app: ReturnType<typeof createApp>;
before(async () => {
  t = await setup(env);
  app = createApp({ ...t.deps, fetch: fakeFetch });
});
after(async () => {
  await t?.close();
});
const site = () => browser(app);

describe('swaps', () => {
  it('passes reads through with our key, which the browser never sees', async () => {
    calls = [];
    const r = await site().get('/api/swap/configs');
    assert.equal(r.status, 200);
    assert.equal(r.body.supported_network[0].chainId, '0x1');
    assert.equal(r.headers.get('set-cookie'), null, 'upstream headers are not passed on');
    assert.equal(calls[0]!.headers['x-api-key'], KEY);
    assert.ok(!JSON.stringify(r.body).includes(KEY));

    await site().get('/api/swap/configs');
    assert.equal(calls.length, 1, 'configs are cached');

    const q = await site().get('/api/swap/quotation?fromToken=&fromNetwork=ethereum&toToken=0xa0b8&toNetwork=ethereum&amount=1.5');
    assert.equal(q.status, 200);
    assert.match(calls.at(-1)!.url, /fromToken=undefined&fromNetwork=ethereum&toToken=0xa0b8&toNetwork=ethereum&amount=1\.5$/);
  });

  it('checks every parameter', async () => {
    const bad = [
      '/api/swap/quotation?fromToken=&fromNetwork=eth%2Fx&toToken=&toNetwork=ethereum&amount=1',
      '/api/swap/quotation?fromToken=&fromNetwork=ethereum&toToken=&toNetwork=ethereum&amount=-1',
      '/api/swap/quotation?fromToken=&fromNetwork=ethereum&toToken=&toNetwork=ethereum&amount=1e9',
      '/api/swap/tokens?chainId=../../admin',
      '/api/swap/status?requestId=a%2Fb',
    ];
    for (const p of bad) assert.equal((await site().get(p)).status, 400, p);
  });

  it('sets the fee and payout address itself, whatever the browser sends', async () => {
    calls = [];
    const r = await site().post('/api/swap/swap', {
      fromTokenId: '7',
      toTokenId: 9,
      amount: '100',
      userAddress: USER,
      destinationAddress: USER,
      exchangeType: 'DEX',
      fromNetworkType: 'EVM',
      fromChainId: '0x1',
      fee: 0,
      referrerAddress: '0x' + 'ee'.repeat(20),
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.requestId, 'req-1');
    const sent = calls.at(-1)!;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.body.fee, 1);
    assert.equal(sent.body.referrerAddress, EVM_REF);
    assert.equal(sent.body.amount, 100);

    await site().post('/api/swap/swap', { fromTokenId: '1', toTokenId: '2', amount: '1', destinationAddress: SOL_REF, exchangeType: 'DEX', fromChainId: '0x11' });
    assert.equal(calls.at(-1)!.body.referrerAddress, SOL_REF, 'Solana routes pay the Solana address');
    await site().post('/api/swap/swap', { fromTokenId: '1', toTokenId: '2', amount: '1', destinationAddress: USER, exchangeType: 'CEX', fromNetworkType: 'EVM' });
    assert.equal(calls.at(-1)!.body.referrerAddress, undefined, 'CEX routes are credited to the API key');
  });

  it('refuses a swap that is not the one asked for, and passes refusals on as short messages', async () => {
    swapReply = () => ({ status: 200, body: { requestId: 'x', fromTokenInfo: { id: 999 }, toTokenInfo: { id: 2 } } });
    const swapped = await site().post('/api/swap/swap', { fromTokenId: '1', toTokenId: '2', amount: '1', destinationAddress: USER });
    assert.equal(swapped.status, 502);

    swapReply = () => ({ status: 200, body: { err: 'Amount below <b>minimum</b>' } });
    const low = await site().post('/api/swap/swap', { fromTokenId: '1', toTokenId: '2', amount: '1', destinationAddress: USER });
    assert.equal(low.status, 400);
    assert.equal(low.body.error, 'Amount below  b minimum /b');

    swapReply = () => ({ status: 401, body: { message: 'bad key' } });
    assert.equal((await site().post('/api/swap/swap', { fromTokenId: '1', toTokenId: '2', amount: '1', destinationAddress: USER })).status, 503);

    assert.equal((await site().post('/api/swap/swap', { fromTokenId: '1', toTokenId: '2', amount: '1', destinationAddress: 'short' })).status, 400);
    assert.equal((await site().post('/api/swap/swap', { fromTokenId: '1', toTokenId: '2', amount: '1', destinationAddress: USER, slippage: 50 })).status, 400);
  });

  it('gives a fresh Solana blockhash and swap status', async () => {
    const h = await site().get('/api/swap/solana/blockhash');
    assert.equal(h.body.blockhash, 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi');
    const s = await site().get('/api/swap/status?requestId=req-1&txId=0xabc123def456');
    assert.equal(s.body.status, 'completed');
  });
});

describe('wallet balances', () => {
  it('reads a coin or token balance from the chain, keeping gas back on the native coin', async () => {
    calls = [];
    const eth = await site().get(`/api/swap/balance?network=ethereum&address=${USER}&token=`);
    assert.equal(eth.status, 200);
    assert.deepEqual(eth.body, { balance: '1000000000000000000', decimals: 18, reserve: String(1_000_000_000n * 1_000_000n) });
    const rpcCalls = calls.filter((x) => x.url.startsWith('https://eth.test'));
    assert.ok(rpcCalls.every((x) => !('x-api-key' in x.headers)), 'our RocketX key is never sent to a chain node');

    const usdc = await site().get(`/api/swap/balance?network=ethereum&address=${USER}&token=0x${'a0'.repeat(20)}`);
    assert.deepEqual(usdc.body, { balance: '123450000', decimals: 6 });
    assert.equal(calls.at(-1)!.body.params[0].to, '0x' + 'a0'.repeat(20));

    const before = calls.length;
    await site().get(`/api/swap/balance?network=ethereum&address=${USER}&token=0x${'a0'.repeat(20)}`);
    assert.equal(calls.length, before, 'balances are cached for a few seconds');
  });

  it('reads Solana balances from our own Solana node', async () => {
    calls = [];
    const sol = await site().get(`/api/swap/balance?network=solana&address=${SOL_REF}&token=`);
    assert.deepEqual(sol.body, { balance: '2500000000', decimals: 9, reserve: '10000000' });
    const spl = await site().get(`/api/swap/balance?network=solana&address=${SOL_REF}&token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`);
    assert.deepEqual(spl.body, { balance: '3000000', decimals: 6 });
    assert.ok(calls.every((x) => !x.url.startsWith('https://elsewhere.test')));
  });

  it('accepts network ids with spaces and brackets, like "Base Chain"', async () => {
    const b = await site().get(`/api/swap/balance?network=${encodeURIComponent('Base Chain')}&address=${USER}&token=`);
    assert.equal(b.status, 200);
    assert.equal(b.body.decimals, 18);
    const q = await site().get(`/api/swap/quotation?fromToken=&fromNetwork=${encodeURIComponent('Base Chain')}&toToken=&toNetwork=${encodeURIComponent('Manta Network (EVM)')}&amount=0.1`);
    assert.equal(q.status, 200);
    assert.match(calls.at(-1)!.url, /fromNetwork=Base\+Chain&.*toNetwork=Manta\+Network\+%28EVM%29/);
    for (const bad of ['eth/../x', 'eth;x', 'eth\nx', 'two  spaces'.replace('  ', '\t'), 'a'.repeat(101)])
      assert.equal((await site().get(`/api/swap/quotation?fromToken=&fromNetwork=${encodeURIComponent(bad)}&toToken=&toNetwork=ethereum&amount=1`)).status, 400, JSON.stringify(bad));
  });

  it('falls back on a public node when the one RocketX names is down', async () => {
    calls = [];
    const b = await site().get(`/api/swap/balance?network=polygon&address=${USER}&token=`);
    assert.equal(b.status, 200);
    assert.equal(b.body.balance, '1000000000000000000');
    assert.ok(calls.some((x) => x.url.startsWith('https://dead.test')) && calls.some((x) => x.url.startsWith('https://polygon-bor-rpc.publicnode.com')));
  });

  it('refuses bad input, other chains and internal node addresses', async () => {
    for (const q of [
      `network=ethereum&address=0x123&token=`,
      `network=ethereum&address=${USER}&token=not-a-token`,
      `network=solana&address=${USER}&token=`,
      `network=BTC&address=bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq&token=`,
      `network=nowhere&address=${USER}&token=`,
      `network=sneaky&address=${USER}&token=`,
    ]) {
      calls = [];
      const r = await site().get(`/api/swap/balance?${q}`);
      assert.equal(r.status, 400, q);
      assert.ok(calls.every((x) => !x.url.includes('127.0.0.1')), 'never calls an internal address');
    }
  });
});

describe('tokenized stocks', () => {
  it('lists xStocks RocketX can swap, with prices and the holders public profiles show', async () => {
    const data = (o: object) => t.deps.sql.json(o as never);
    await t.deps.sql`INSERT INTO profiles (slug, name, category, data, raw) VALUES
      ('nancy-pelosi', 'Nancy Pelosi', 'politician', ${data({ holdings: [{ ticker: 'NVDA', weight: 20 }, { ticker: 'AAPL', weight: 10 }] })}, '{}'),
      ('ken-griffin', 'Ken Griffin', 'hedge-fund', ${data({ holdings: [{ ticker: 'MSFT', weight: 5 }, { ticker: 'AAPL', weight: 4 }], positions: [{ ticker: 'nvda' }] })}, '{}')`;
    calls = [];
    const r = await site().get('/api/swap/stocks');
    assert.equal(r.status, 200);
    const { stocks } = r.body;
    assert.deepEqual(stocks.map((s: any) => s.ticker), ['AAPL', 'NVDA'], 'only real xStocks on RocketX with a price, busiest first');
    const nvda = stocks[1];
    assert.equal(nvda.name, 'NVIDIA');
    assert.equal(nvda.token.id, 40);
    assert.equal(nvda.token.token_decimals, 8);
    assert.equal(nvda.token.icon_url, 'https://cg.test/nvda.png', 'unsafe icon addresses are replaced');
    assert.equal(nvda.d1, -2.9);
    assert.equal(nvda.volume, 6_700_000);
    assert.equal(nvda.spark.length, 42);
    assert.deepEqual(nvda.holders.map((h: any) => h.slug).sort(), ['ken-griffin', 'nancy-pelosi']);
    assert.equal(stocks[0].holderCount, 0, "a lower holding (members only) does not count");
    assert.equal(stocks[0].d7, null);
    assert.ok(calls.some((c) => c.url.startsWith('https://cg.test/api/v3/coins/markets?') && c.url.includes('category=xstocks-ecosystem')));
    assert.ok(!JSON.stringify(r.body).includes(KEY));

    calls = [];
    await site().get('/api/swap/stocks');
    assert.equal(calls.length, 0, 'the list is cached');
  });

  it('says so when prices cannot be loaded', async () => {
    const other = await setup(env);
    cgDown = true;
    try {
      const fresh = createApp({ ...other.deps, fetch: fakeFetch });
      assert.equal((await browser(fresh).get('/api/swap/stocks')).status, 502);
    } finally {
      cgDown = false;
      await other.close();
    }
  });
});

describe('wallet holdings', () => {
  it('lists the popular coins an EVM wallet holds, with dollar values, in one call per chain', async () => {
    calls = [];
    const r = await site().get(`/api/swap/holdings?address=${USER}`);
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.holdings.map((h: any) => [h.network, h.token.token_symbol, h.balance, h.decimals, h.usd]),
      [
        ['ethereum', 'ETH', '2000000000000000000', 18, 6000],
        ['ethereum', 'USDC', '5000000', 6, 5],
      ],
    );
    assert.equal(r.body.partial, false);
    assert.equal(Object.keys(r.body.holdings[0].token).includes('score'), false, 'only the token fields the page uses');
    const node = calls.filter((x) => x.url.startsWith('https://eth.test'));
    assert.equal(node.length, 1, 'one multicall for the chain');
    assert.equal(node[0]!.body.params[0].to, MULTICALL3);
    assert.ok(node.every((x) => !('x-api-key' in x.headers)));
    assert.ok(!calls.some((x) => x.url.includes('127.0.0.1')), 'never an internal node');

    const n = calls.length;
    await site().get(`/api/swap/holdings?address=${USER.toUpperCase().replace('0X', '0x')}`);
    assert.equal(calls.length, n, 'cached for a short while');
  });

  it('lists Solana coins and tokenized stocks RocketX can swap, leaving out unknown tokens', async () => {
    cgDown = false;
    await site().get('/api/swap/stocks');
    calls = [];
    const r = await site().get(`/api/swap/holdings?address=${SOL_REF}`);
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.holdings.map((h: any) => [h.token.token_symbol, h.balance, h.decimals, h.usd]),
      [
        ['SOL', '2500000000', 9, 375],
        ['NVDAX', '50000000', 8, 60.75],
        ['USDC', '3000000', 6, 3],
      ],
    );
    assert.ok(calls.some((x) => x.url.includes(`keyword=${SPAM_MINT}`)), 'unknown coins are looked up');
    assert.ok(calls.every((x) => !x.url.startsWith('https://elsewhere.test')), 'our own Solana node');
  });

  it('refuses bad addresses', async () => {
    for (const a of ['', '0x123', 'not an address', '0x' + 'g'.repeat(40)]) assert.equal((await site().get(`/api/swap/holdings?address=${encodeURIComponent(a)}`)).status, 400, a);
  });
});

describe('swap settings', () => {
  it('is off without a key, and only through the website when Netlify signing is on', async () => {
    const off = await setup();
    try {
      assert.equal((await browser(off.app).get('/api/swap/configs')).status, 503);
    } finally {
      await off.close();
    }
    const signed = await setup({ ...env, NETLIFY_PROXY_SECRET: 'p'.repeat(40) });
    try {
      const direct = createApp({ ...signed.deps, fetch: fakeFetch });
      assert.equal((await browser(direct).get('/api/swap/configs')).status, 403);
    } finally {
      await signed.close();
    }
  });

  it('rejects bad settings', () => {
    const m = (e: Record<string, string>) => missingSettings(loadConfig({ STRIPE_SECRET_KEY: 'x', STRIPE_WEBHOOK_SECRET: 'x', STRIPE_PRICE_YEARLY: 'x', STRIPE_PRICE_MONTHLY: 'x', TRADES_WEBHOOK_SECRET: 't'.repeat(30), ...e }));
    assert.deepEqual(m({}), []);
    assert.ok(m({ ROCKETX_FEE_PERCENT: '5' }).some((x) => x.startsWith('ROCKETX_FEE_PERCENT')));
    assert.ok(m({ ROCKETX_EVM_REFERRER: 'nope' }).some((x) => x.startsWith('ROCKETX_EVM_REFERRER')));
    assert.ok(m({ ROCKETX_BASE_URL: 'http://evil.example' }).some((x) => x.startsWith('ROCKETX_BASE_URL')));
  });
});

describe('node addresses from RocketX', () => {
  it('accepts public https hosts only', () => {
    assert.equal(safeRpcUrl('https://eth-mainnet.public.blastapi.io'), 'https://eth-mainnet.public.blastapi.io/');
    for (const bad of ['http://eth.example.com', 'https://127.0.0.1/rpc', 'https://[::1]/', 'https://localhost/', 'https://node.internal/', 'https://user:pw@eth.example.com', 'https://eth.example.com:8545', 'file:///etc/passwd', null, 42])
      assert.equal(safeRpcUrl(bad), null, String(bad));
  });
});
