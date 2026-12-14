// Crypto swaps through RocketX: the API key, fee and payout address stay on the server; requests are checked.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig, missingSettings } from '../src/config.ts';
import { browser, setup } from './helpers.ts';

const KEY = 'rx-test-key-0123456789';
const EVM_REF = '0x' + 'ab'.repeat(20);
const SOL_REF = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const USER = '0x' + '12'.repeat(20);

type Call = { url: string; method: string; headers: Record<string, string>; body: any };
let t: Awaited<ReturnType<typeof setup>>;
let calls: Call[] = [];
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
  if (url.startsWith('https://solana.test')) return json(200, { result: { value: { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 99 } } });
  const path = new URL(url).pathname;
  if (path === '/v1/configs') return json(200, { supported_network: [{ id: 'ethereum', chainId: '0x1', type: 'EVM' }] });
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
      '/api/swap/quotation?fromToken=&fromNetwork=eth%20x&toToken=&toNetwork=ethereum&amount=1',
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
