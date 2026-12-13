// Netlify forwards the website's /api/* calls to this API and signs each one (netlify.toml: signed = "API_SIGNATURE_TOKEN").
// The signature is a JWS in the x-nf-sign header: HS256 over {"iss":"netlify","exp":...,"site_url":...}
// with the secret stored in Netlify's API_SIGNATURE_TOKEN and in this API's NETLIFY_PROXY_SECRET.
// A valid signature proves the request came through the website, so its visitor-IP header can be trusted.
import { createHmac, timingSafeEqual } from 'node:crypto';

const SKEW_SECONDS = 300;

function part(s: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function validNetlifySignature(token: string | undefined, secret: string, now = Date.now()): boolean {
  if (!token || !secret || token.length > 4096) return false;
  const [h, p, sig, extra] = token.split('.');
  if (!h || !p || !sig || extra !== undefined) return false;

  const header = part(h);
  if (!header || header.alg !== 'HS256') return false;

  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;

  const payload = part(p);
  if (!payload || payload.iss !== 'netlify') return false;
  const exp = payload.exp;
  if (typeof exp !== 'number' || exp + SKEW_SECONDS < now / 1000) return false;
  return true;
}
