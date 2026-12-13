// Stock and ETF logos for tickers the website has no built-in logo for (new tickers arrive with every trade).
// The first request for a ticker fetches its logo from Financial Modeling Prep, turns it into a 96×96 tile
// (same look as the website's built-in ones: see scripts/fetch-logos.mjs in the website repo) and keeps it in
// Postgres, so later requests never leave the server and visitors' browsers only ever talk to our own site.
// Pure JavaScript (pngjs), so nothing native has to load in the Docker image.
import { PNG } from 'pngjs';

export const SIZE = 96;
const INNER = Math.round(SIZE * 0.72);
const NAVY = [15, 22, 38] as const;
const WHITE = [255, 255, 255] as const;
type RGB = readonly [number, number, number];

/** Tickers look like NVDA, BRK.B, BF-B or 7203.T: letters, digits, "." and "-", at most 12 characters. */
export function normalizeTicker(raw: string): string | null {
  const t = raw.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(t) ? t : null;
}

export const sourceUrl = (ticker: string) =>
  `https://financialmodelingprep.com/image-stock/${encodeURIComponent(ticker.replace(/\./g, '-'))}.png`;

type Img = { w: number; h: number; data: Uint8Array };

/** Resizes RGBA with premultiplied alpha: box-averaging when shrinking, bilinear when growing. */
function resize(src: Img, w: number, h: number): Img {
  const out = new Uint8Array(w * h * 4);
  const sx = src.w / w;
  const sy = src.h / h;
  const px = (x: number, y: number, c: number) => src.data[(y * src.w + x) * 4 + c]!;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      if (sx > 1 || sy > 1) {
        const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
        const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
        for (let yy = y0; yy < Math.min(y1, src.h); yy++)
          for (let xx = x0; xx < Math.min(x1, src.w); xx++) {
            const al = px(xx, yy, 3);
            r += px(xx, yy, 0) * al; g += px(xx, yy, 1) * al; b += px(xx, yy, 2) * al; a += al; n++;
          }
      } else {
        const fx = Math.max(0, (x + 0.5) * sx - 0.5), fy = Math.max(0, (y + 0.5) * sy - 0.5);
        const xa = Math.min(Math.floor(fx), src.w - 1), ya = Math.min(Math.floor(fy), src.h - 1);
        const xb = Math.min(xa + 1, src.w - 1), yb = Math.min(ya + 1, src.h - 1);
        const tx = fx - xa, ty = fy - ya;
        for (const [xx, yy, wt] of [[xa, ya, (1 - tx) * (1 - ty)], [xb, ya, tx * (1 - ty)], [xa, yb, (1 - tx) * ty], [xb, yb, tx * ty]] as const) {
          const al = px(xx, yy, 3) * wt;
          r += px(xx, yy, 0) * al; g += px(xx, yy, 1) * al; b += px(xx, yy, 2) * al; a += al; n += wt;
        }
      }
      const o = (y * w + x) * 4;
      if (a > 0) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; }
      out[o + 3] = n ? a / n : 0;
    }
  }
  return { w, h, data: out };
}

/** Draws img centred on a SIZE×SIZE square of colour bg, blending its transparent parts into bg. */
function onSquare(img: Img, bg: RGB): Buffer {
  const png = new PNG({ width: SIZE, height: SIZE, colorType: 2, inputHasAlpha: true });
  const ox = Math.floor((SIZE - img.w) / 2);
  const oy = Math.floor((SIZE - img.h) / 2);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const o = (y * SIZE + x) * 4;
      const ix = x - ox, iy = y - oy;
      const inside = ix >= 0 && iy >= 0 && ix < img.w && iy < img.h;
      const i = (iy * img.w + ix) * 4;
      const a = inside ? img.data[i + 3]! / 255 : 0;
      for (let c = 0; c < 3; c++) png.data[o + c] = Math.round((inside ? img.data[i + c]! : 0) * a + bg[c]! * (1 - a));
      png.data[o + 3] = 255;
    }
  return PNG.sync.write(png, { colorType: 2 });
}

/** Turns any logo PNG into an opaque 96×96 tile, or null if it is not a usable image. */
export function makeTile(buf: Buffer): Buffer | null {
  // Only PNGs of a sane size: never decode something huge just because a URL returned it.
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  if (!w || !h || w > 1024 || h > 1024) return null;
  let src: Img;
  try {
    const png = PNG.sync.read(buf);
    src = { w: png.width, h: png.height, data: png.data };
  } catch {
    return null;
  }

  let clear = 0, solid = 0, lum = 0;
  let minX = src.w, minY = src.h, maxX = -1, maxY = -1;
  for (let y = 0; y < src.h; y++)
    for (let x = 0; x < src.w; x++) {
      const i = (y * src.w + x) * 4;
      if (src.data[i + 3]! < 128) clear++;
      else {
        lum += (0.2126 * src.data[i]! + 0.7152 * src.data[i + 1]! + 0.0722 * src.data[i + 2]!) / 255;
        solid++;
      }
      if (src.data[i + 3]! > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  if (!solid) return null; // fully transparent: nothing to show

  if (clear / (src.w * src.h) > 0.04) {
    // A logo on a transparent background: trim it, then centre it on white, or on navy if it is light.
    const bg = lum / solid > 0.82 ? NAVY : WHITE;
    const cw = maxX - minX + 1, ch = maxY - minY + 1;
    const crop = new Uint8Array(cw * ch * 4);
    for (let y = 0; y < ch; y++) crop.set(src.data.subarray(((minY + y) * src.w + minX) * 4, ((minY + y) * src.w + maxX + 1) * 4), y * cw * 4);
    const k = INNER / Math.max(cw, ch);
    return onSquare(resize({ w: cw, h: ch, data: crop }, Math.max(1, Math.round(cw * k)), Math.max(1, Math.round(ch * k))), bg);
  }
  // Already a solid tile: fit it into the square, filling any gap with its corner colour.
  const corner: RGB = [src.data[0]!, src.data[1]!, src.data[2]!];
  const k = SIZE / Math.max(src.w, src.h);
  return onSquare(resize(src, Math.max(1, Math.round(src.w * k)), Math.max(1, Math.round(src.h * k))), corner);
}

/** Downloads and tiles a ticker's logo. null = no logo exists; throws if the source could not be reached. */
export async function fetchLogoTile(ticker: string, fetchImpl: typeof fetch = fetch): Promise<Buffer | null> {
  const res = await fetchImpl(sourceUrl(ticker), { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`logo source: HTTP ${res.status}`);
  const type = res.headers.get('content-type') || '';
  if (!type.startsWith('image/png')) return null;
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > 1024 * 1024) return null;
  return makeTile(body);
}
