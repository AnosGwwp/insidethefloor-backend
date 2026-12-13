// Logins, sessions and passwords: the protections around members' accounts.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, scryptSync } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { loadConfig, missingSettings } from '../src/config.ts';
import { needsRehash, passwordProblem } from '../src/lib/password.ts';
import { validNetlifySignature } from '../src/lib/proxy.ts';
import { browser, setup } from './helpers.ts';

const PROXY_SECRET = 'netlify-proxy-secret-0123456789abcdef';

/** What Netlify puts in x-nf-sign: an HS256 JWS signed with the shared secret. */
function netlifySign(claims: Record<string, unknown> = {}, secret = PROXY_SECRET, alg = 'HS256') {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const payload = { iss: 'netlify', exp: Math.floor(Date.now() / 1000) + 60, site_url: 'https://insidertrading.pro', ...claims };
  const head = `${enc({ alg, typ: 'JWT' })}.${enc(payload)}`;
  return `${head}.${createHmac('sha256', secret).update(head).digest('base64url')}`;
}

describe('passwords', () => {
  it('refuses common and easy passwords, and ones made from the email', () => {
    assert.match(passwordProblem('password123')!, /most common/);
    assert.match(passwordProblem('Password2024!')!, /most common/);
    assert.match(passwordProblem('qwertyuiop')!, /most common/);
    assert.match(passwordProblem('aaaaaaaaaaaa')!, /too easy/);
    assert.match(passwordProblem('johnsmith99', 'johnsmith@example.com')!, /email/);
    assert.equal(passwordProblem('correct horse battery'), null);
    assert.equal(passwordProblem('a-long-and-unusual-one', 'ann@example.com'), null);
  });

  it('knows which stored hashes use the old, weaker settings', () => {
    assert.equal(needsRehash('scrypt$16384$8$1$salt$hash'), true);
    assert.equal(needsRehash('scrypt$65536$8$2$salt$hash'), false);
  });
});

describe('accounts without the Netlify secret (local development)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  before(async () => {
    t = await setup();
  });
  after(async () => {
    await t?.close();
  });

  it('turns away a common password at sign-up', async () => {
    const r = await browser(t.app).post('/api/auth/signup', { email: 'weak@example.com', password: 'password123' });
    assert.equal(r.status, 400);
    assert.equal(r.body.field, 'password');
  });

  it('upgrades an old password hash when its owner logs in', async () => {
    const salt = randomBytes(16);
    const key = scryptSync('old but fine pw', salt, 64, { N: 16384, r: 8, p: 1 });
    const old = ['scrypt', 16384, 8, 1, salt.toString('base64url'), key.toString('base64url')].join('$');
    await t.sql`INSERT INTO users (email, password_hash) VALUES ('old@example.com', ${old})`;

    const r = await browser(t.app).post('/api/auth/login', { email: 'old@example.com', password: 'old but fine pw' });
    assert.equal(r.status, 200);
    const [row] = await t.sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE email = 'old@example.com'`;
    assert.match(row!.password_hash, /^scrypt\$65536\$8\$2\$/);
    // and the new hash still works
    assert.equal((await browser(t.app).post('/api/auth/login', { email: 'old@example.com', password: 'old but fine pw' })).status, 200);
  });

  it('"log out on all devices" ends every session of the account', async () => {
    const phone = browser(t.app);
    const laptop = browser(t.app);
    assert.equal((await phone.post('/api/auth/signup', { email: 'two@example.com', password: 'two devices here' })).status, 201);
    assert.equal((await laptop.post('/api/auth/login', { email: 'two@example.com', password: 'two devices here' })).status, 200);

    assert.equal((await laptop.post('/api/auth/logout-all')).status, 200);
    assert.equal((await laptop.get('/api/auth/me')).body.user, null);
    assert.equal((await phone.get('/api/auth/me')).body.user, null);
    assert.equal((await browser(t.app).post('/api/auth/logout-all')).status, 401);
  });

  it('refuses oversized requests', async () => {
    const r = await browser(t.app).post('/api/auth/login', { email: 'x@example.com', password: 'p'.repeat(20_000) });
    assert.equal(r.status, 413);
  });
});

describe('accounts behind Netlify (NETLIFY_PROXY_SECRET set)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  before(async () => {
    t = await setup({ NETLIFY_PROXY_SECRET: PROXY_SECRET, COOKIE_SECURE: 'true' });
  });
  after(async () => {
    await t?.close();
  });
  const viaSite = (ip = '203.0.113.7') => () => ({ 'x-nf-sign': netlifySign(), 'x-nf-client-connection-ip': ip });

  it('accepts only requests Netlify signed', async () => {
    const body = { email: 'direct@example.com', password: 'a good password' };
    // Calling the API address directly, with or without a faked IP header
    assert.equal((await browser(t.app).post('/api/auth/signup', body)).status, 403);
    assert.equal((await browser(t.app, { 'x-nf-client-connection-ip': '1.2.3.4' }).post('/api/auth/login', body)).status, 403);
    // Bad signatures
    for (const sign of [
      netlifySign({}, 'not-the-right-secret-0123456789abcdef'),
      netlifySign({ exp: Math.floor(Date.now() / 1000) - 3600 }),
      netlifySign({ exp: undefined }),
      netlifySign({ iss: 'someone-else' }),
      netlifySign({}, PROXY_SECRET, 'none'),
      'garbage',
    ])
      assert.equal((await browser(t.app, { 'x-nf-sign': sign }).post('/api/auth/signup', body)).status, 403, sign);

    assert.equal((await browser(t.app, viaSite()).post('/api/auth/signup', body)).status, 201);
  });

  it('sets a __Host- cookie that only works through the website', async () => {
    const b = browser(t.app, viaSite());
    const r = await b.post('/api/auth/signup', { email: 'host@example.com', password: 'cookie monster pw' });
    assert.equal(r.status, 201);
    const set = r.headers.get('set-cookie')!;
    assert.match(set, /^__Host-itp_session=/);
    assert.match(set, /Secure/);
    assert.match(set, /HttpOnly/);
    assert.match(set, /Path=\//);
    assert.doesNotMatch(set, /Domain=/i);

    assert.equal((await b.get('/api/auth/me')).body.user.email, 'host@example.com');
    // The same cookie sent straight to the API address is not a login
    const direct = await t.app.request('/api/trades', { headers: { cookie: b.cookie } });
    assert.equal(direct.status, 401);
    assert.equal((await t.app.request('/api/auth/me', { headers: { cookie: b.cookie } })).status, 403);
  });

  it('counts sign-ups per real visitor IP', async () => {
    for (let i = 0; i < 10; i++)
      assert.equal((await browser(t.app, viaSite('198.51.100.1')).post('/api/auth/signup', { email: `n${i}@example.com`, password: 'fine password' })).status, 201);
    const blocked = await browser(t.app, viaSite('198.51.100.1')).post('/api/auth/signup', { email: 'n10@example.com', password: 'fine password' });
    assert.equal(blocked.status, 429);
    const other = await browser(t.app, viaSite('198.51.100.2')).post('/api/auth/signup', { email: 'n11@example.com', password: 'fine password' });
    assert.equal(other.status, 201);
  });

  it('still lets the data provider and Stripe in with their own keys', async () => {
    assert.equal((await t.app.request('/api/health')).status, 200);
    const r = await t.app.request('/api/profiles', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401); // the provider token is checked, not the website signature
  });
});

describe('settings', () => {
  it('requires a long, separate NETLIFY_PROXY_SECRET when set', () => {
    const base = { TRADES_WEBHOOK_SECRET: 'trades-secret-0123456789abcdef', STRIPE_SECRET_KEY: 'x', STRIPE_WEBHOOK_SECRET: 'x', STRIPE_PRICE_YEARLY: 'x', STRIPE_PRICE_MONTHLY: 'x' };
    assert.deepEqual(missingSettings(loadConfig(base)), []);
    assert.match(missingSettings(loadConfig({ ...base, NETLIFY_PROXY_SECRET: 'short' })).join(), /min 32/);
    assert.match(
      missingSettings(loadConfig({ ...base, NETLIFY_PROXY_SECRET: 'trades-secret-0123456789abcdef-and-more', TRADES_WEBHOOK_SECRET: 'trades-secret-0123456789abcdef-and-more' })).join(),
      /must differ/,
    );
  });

  it('checks the signature itself, not just its shape', () => {
    const good = netlifySign();
    assert.equal(validNetlifySignature(good, PROXY_SECRET), true);
    const [h, p] = good.split('.');
    assert.equal(validNetlifySignature(`${h}.${p}.`, PROXY_SECRET), false);
    assert.equal(validNetlifySignature(`${h}.${p}`, PROXY_SECRET), false);
    assert.equal(validNetlifySignature(good, ''), false);
  });
});
