// Logo tiles for tickers the website has no built-in logo for.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PNG } from 'pngjs';
import { createApp } from '../src/app.ts';
import { makeTile, normalizeTicker, SIZE, sourceUrl } from '../src/lib/logos.ts';
import { setup } from './helpers.ts';

/** A w×h PNG: a square of colour fg in the middle, background bg (RGBA). */
function png(w: number, h: number, fg: number[], bg: number[]) {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const inner = x > w / 4 && x < (3 * w) / 4 && y > h / 4 && y < (3 * h) / 4;
      p.data.set(inner ? fg : bg, (y * w + x) * 4);
    }
  return PNG.sync.write(p);
}
const pixel = (tile: Buffer, x: number, y: number) => {
  const p = PNG.sync.read(tile);
  return [...p.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 3)];
};

describe('logo tiles', () => {
  it('centres a dark logo on white and a light one on navy', () => {
    const dark = makeTile(png(250, 250, [20, 40, 200, 255], [0, 0, 0, 0]))!;
    const p = PNG.sync.read(dark);
    assert.deepEqual([p.width, p.height], [SIZE, SIZE]);
    assert.deepEqual(pixel(dark, 0, 0), [255, 255, 255]);
    assert.deepEqual(pixel(dark, 48, 48), [20, 40, 200]);
    // trimmed and enlarged: the logo now fills the middle 72%
    assert.deepEqual(pixel(dark, 20, 48), [20, 40, 200]);

    const light = makeTile(png(100, 100, [250, 250, 250, 255], [0, 0, 0, 0]))!;
    assert.deepEqual(pixel(light, 0, 0), [15, 22, 38]);
  });

  it('keeps a solid square logo as it is', () => {
    const solid = makeTile(png(100, 100, [255, 255, 255, 255], [10, 20, 30, 255]))!;
    assert.deepEqual(pixel(solid, 0, 0), [10, 20, 30]);
    assert.deepEqual(pixel(solid, 48, 48), [255, 255, 255]);
  });

  it('refuses anything that is not a sensible PNG', () => {
    assert.equal(makeTile(Buffer.from('<html>not found</html>')), null);
    assert.equal(makeTile(png(10, 10, [0, 0, 0, 0], [0, 0, 0, 0])), null, 'fully transparent');
    const huge = png(10, 10, [1, 1, 1, 255], [0, 0, 0, 255]);
    huge.writeUInt32BE(50_000, 16); // claims to be 50000 px wide
    assert.equal(makeTile(huge), null);
  });

  it('accepts only ticker-shaped names', () => {
    assert.equal(normalizeTicker(' brk.b '), 'BRK.B');
    assert.equal(normalizeTicker('7203.T'), '7203.T');
    for (const bad of ['', '../etc/passwd', 'A/B', 'NVDA?x=1', 'X'.repeat(13), '.NVDA']) assert.equal(normalizeTicker(bad), null, bad);
    assert.equal(sourceUrl('BRK.B'), 'https://financialmodelingprep.com/image-stock/BRK-B.png');
  });
});

describe('GET /api/logos/:ticker.png', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let app: ReturnType<typeof createApp>;
  const asked: string[] = [];
  let down = false;
  before(async () => {
    t = await setup();
    const fake: typeof fetch = async (url) => {
      asked.push(String(url));
      if (down) return new Response('busy', { status: 503 });
      if (String(url).endsWith('/NVDA.png')) return new Response(new Uint8Array(png(100, 100, [118, 185, 0, 255], [0, 0, 0, 0])), { headers: { 'content-type': 'image/png' } });
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/html' } });
    };
    app = createApp({ ...t.deps, fetch: fake });
  });
  after(async () => {
    await t?.close();
  });

  it('downloads a logo once, then serves it from the database', async () => {
    const r = await app.request('/api/logos/nvda.png');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.match(r.headers.get('cache-control')!, /public, max-age=604800/);
    assert.equal(PNG.sync.read(Buffer.from(await r.arrayBuffer())).width, SIZE);

    const again = await app.request('/api/logos/NVDA.png');
    assert.equal(again.status, 200);
    assert.equal(asked.filter((u) => u.endsWith('/NVDA.png')).length, 1);
  });

  it('remembers tickers without a logo', async () => {
    assert.equal((await app.request('/api/logos/ZZZZQ.png')).status, 404);
    const again = await app.request('/api/logos/ZZZZQ.png');
    assert.equal(again.status, 404);
    assert.match(again.headers.get('cache-control')!, /max-age=86400/);
    assert.equal(asked.filter((u) => u.endsWith('/ZZZZQ.png')).length, 1);
  });

  it('does not store anything when the source is down', async () => {
    down = true;
    const r = await app.request('/api/logos/AAPL.png');
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const [row] = await t.sql`SELECT 1 FROM logos WHERE ticker = 'AAPL'`;
    assert.equal(row, undefined);
    down = false;
  });

  it('refuses odd names without asking the source', async () => {
    const before = asked.length;
    for (const path of ['/api/logos/..%2F..%2Fetc.png', '/api/logos/NVDA', '/api/logos/NVDA.svg', '/api/logos/%3Cscript%3E.png'])
      assert.equal((await app.request(path)).status, 404, path);
    assert.equal(asked.length, before);
  });

  it('leaves other API answers uncached', async () => {
    assert.equal((await app.request('/api/auth/me')).headers.get('cache-control'), 'no-store');
  });
});
