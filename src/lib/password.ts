// Password hashing with scrypt (built into Node, no native add-ons needed).
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const scrypt = (password: string, salt: Buffer, keylen: number, options: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(password, salt, keylen, options, (err, key) => (err ? reject(err) : resolve(key))),
  );

// One of OWASP's recommended scrypt settings (N=2^16, r=8, p=2): about 64 MiB and a fifth of a second
// per hash, so stolen hashes are very slow to guess. Older hashes (N=2^14, p=1) still verify and are
// upgraded the next time their owner logs in (see needsRehash).
const N = 65536; // CPU/memory cost
const R = 8;
const P = 2;
const KEYLEN = 64;
const MAXMEM = 160 * 1024 * 1024;

/** Returns "scrypt$N$r$p$salt$hash" (salt and hash in base64url). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return ['scrypt', N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, n, r, p, saltB64, hashB64] = stored.split('$');
  if (algo !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64url');
  const key = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64url'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: MAXMEM,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** True for a hash made with weaker settings than today's: re-hash it after a successful login. */
export function needsRehash(stored: string): boolean {
  const [algo, n, r, p] = stored.split('$');
  return algo !== 'scrypt' || Number(n) < N || Number(r) < R || Number(p) < P;
}

/** A real hash of a random password: checked when the email is unknown, so timing does not reveal which emails exist. */
let dummy: Promise<string> | undefined;
export const dummyHash = () => (dummy ??= hashPassword(randomBytes(16).toString('hex')));

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;

// The most used passwords of 8+ characters (from public breach lists). Anyone guessing tries these first.
const COMMON = new Set(
  `password password1 password12 password123 password1234 passw0rd p@ssw0rd p@ssword 12345678 123456789
  1234567890 12345678910 0123456789 11111111 00000000 88888888 87654321 99999999 12341234 11223344 123123123
  qwertyuiop qwerty123 qwerty12 qwerty1234 1q2w3e4r 1q2w3e4r5t 1qaz2wsx zaq12wsx qazwsxedc asdfghjkl asdf1234
  iloveyou iloveyou1 sunshine princess football baseball basketball superman batman123 starwars whatever
  trustno1 letmein1 letmein123 welcome1 welcome123 changeme abcd1234 abc12345 aa123456 a1234567 admin123
  administrator michael1 jennifer charlie1 jordan23 computer internet monkey123 dragon123 shadow123 master123
  football1 baseball1 freedom1 mustang1 jessica1 1234qwer qwer1234 asdfasdf zxcvbnm1 zxcvbnm123 secret123
  insidertrading insidertrading1 insidertradingpro tradingpro stockmarket stocks123 trading123 money123
  investing investor1 nancypelosi pelosi123`.split(/\s+/),
);

export function passwordProblem(password: unknown, email?: string | null): string | null {
  if (typeof password !== 'string') return 'Enter a password.';
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  const p = password.normalize('NFKC').toLowerCase();
  if (new Set(p).size < 3) return 'This password is too easy to guess. Use a mix of different characters.';
  if (COMMON.has(p) || COMMON.has(p.replace(/[!.?\d]+$/, '')))
    return 'This password is one of the most common ones, so it is easy to guess. Choose another.';
  if (email) {
    // The email, or its name part with a few digits or symbols around it ("johnsmith99", "!johnsmith").
    const local = email.split('@')[0]!;
    const core = p.replace(/^[^a-z]+|[^a-z]+$/g, '');
    if (p === email || core === email || (local.length >= 3 && core === local.replace(/[^a-z]/g, '')))
      return 'Don’t use your email address in your password.';
  }
  return null;
}

export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== 'string') return null;
  const e = email.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  return e;
}
