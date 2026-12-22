import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { browser, setup } from './helpers.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(async () => {
  await t?.close();
});

describe('newsletter', () => {
  it('saves an email once and gives the same answer for a repeat', async () => {
    const b = browser(t.app);
    const first = await b.post('/api/newsletter', { email: ' Reader@Example.com ' });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { ok: true });
    const again = await b.post('/api/newsletter', { email: 'reader@example.com' });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { ok: true });
    const rows = await t.sql`SELECT email FROM newsletter_subscribers`;
    assert.deepEqual(rows.map((r) => r.email), ['reader@example.com']);
  });

  it('rejects a bad address, other websites and non-JSON posts', async () => {
    assert.equal((await browser(t.app).post('/api/newsletter', { email: 'not-an-email' })).status, 400);
    assert.equal((await browser(t.app).post('/api/newsletter', {})).status, 400);
    assert.equal((await browser(t.app).post('/api/newsletter', { email: 'a@example.com' }, { origin: 'https://evil.example' })).status, 403);
    const form = await t.app.request('/api/newsletter', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=a%40example.com',
    });
    assert.equal(form.status, 415);
  });

  it('limits sign-ups from one address', async () => {
    const b = browser(t.app);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await b.post('/api/newsletter', { email: `n${i}@example.com` })).status);
    assert.ok(statuses.includes(429), `expected a 429 in ${statuses.join(',')}`);
  });
});
