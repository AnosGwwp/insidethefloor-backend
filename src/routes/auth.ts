// Sign up, log in, log out, "who am I", change password.
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { browserGuard, clientIp, fail, readJson, requireUser, type AppEnv, type Deps } from '../context.ts';
import { currentSubscription, grantsAccess } from '../lib/access.ts';
import { dummyHash, hashPassword, normalizeEmail, passwordProblem, verifyPassword } from '../lib/password.ts';
import { RateLimiter } from '../lib/ratelimit.ts';
import { COOKIE_NAME, createSession, deleteSession, hashToken } from '../lib/sessions.ts';

export function authRoutes(deps: Deps) {
  const { sql, config } = deps;
  const app = new Hono<AppEnv>();
  const signupByIp = new RateLimiter(10, 60 * 60_000);
  const loginByIp = new RateLimiter(50, 15 * 60_000);
  const loginByEmail = new RateLimiter(10, 15 * 60_000);

  app.use('*', browserGuard(deps));

  async function startSession(c: Context<AppEnv>, userId: string) {
    const { token } = await createSession(sql, userId, config.sessionDays, {
      userAgent: c.req.header('user-agent'),
      ip: clientIp(c),
    });
    setCookie(c, COOKIE_NAME, token, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: config.sessionDays * 86_400,
    });
  }

  async function me(userId: string, email: string, createdAt: Date) {
    const sub = await currentSubscription(sql, userId);
    return {
      user: { email, createdAt },
      hasAccess: grantsAccess(sub),
      subscription: sub && {
        status: sub.status,
        plan: sub.plan,
        currentPeriodEnd: sub.current_period_end,
        cancelAtPeriodEnd: sub.cancel_at_period_end,
      },
    };
  }

  app.post('/signup', async (c) => {
    const wait = signupByIp.hit(clientIp(c));
    if (wait) return fail(c, 429, 'Too many sign-ups from here. Try again later.', { retryAfter: wait });
    const body = await readJson(c);
    const email = normalizeEmail(body.email);
    if (!email) return fail(c, 400, 'Enter a valid email address.', { field: 'email' });
    const problem = passwordProblem(body.password);
    if (problem) return fail(c, 400, problem, { field: 'password' });

    const hash = await hashPassword(body.password as string);
    const [user] = await sql<{ id: string; created_at: Date }[]>`
      INSERT INTO users (email, password_hash) VALUES (${email}, ${hash})
      ON CONFLICT (email) DO NOTHING RETURNING id, created_at`;
    if (!user) return fail(c, 409, 'An account with this email already exists. Log in instead.', { field: 'email' });
    await startSession(c, user.id);
    return c.json(await me(user.id, email, user.created_at), 201);
  });

  app.post('/login', async (c) => {
    const body = await readJson(c);
    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    const wait = Math.max(loginByIp.hit(clientIp(c)), email ? loginByEmail.hit(email) : 0);
    if (wait) return fail(c, 429, 'Too many attempts. Try again in a few minutes.', { retryAfter: wait });
    if (!email || !password) return fail(c, 400, 'Enter your email and password.');

    const [user] = await sql<{ id: string; password_hash: string; created_at: Date }[]>`
      SELECT id, password_hash, created_at FROM users WHERE email = ${email}`;
    const ok = await verifyPassword(password, user?.password_hash ?? (await dummyHash()));
    if (!user || !ok) return fail(c, 401, 'Wrong email or password.');
    loginByEmail.reset(email);
    await startSession(c, user.id);
    return c.json(await me(user.id, email, user.created_at));
  });

  app.post('/logout', async (c) => {
    const token = getCookie(c, COOKIE_NAME);
    if (token) await deleteSession(sql, token);
    deleteCookie(c, COOKIE_NAME, { path: '/', secure: config.cookieSecure });
    return c.json({ ok: true });
  });

  app.get('/me', async (c) => {
    const user = c.get('user');
    if (!user) return c.json({ user: null, hasAccess: false, subscription: null });
    return c.json(await me(user.id, user.email, user.created_at));
  });

  app.post('/password', requireUser, async (c) => {
    const user = c.get('user')!;
    const body = await readJson(c);
    const wait = loginByEmail.hit(user.email);
    if (wait) return fail(c, 429, 'Too many attempts. Try again in a few minutes.', { retryAfter: wait });
    const [row] = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${user.id}`;
    if (!row || !(await verifyPassword(String(body.currentPassword ?? ''), row.password_hash)))
      return fail(c, 401, 'Your current password is wrong.', { field: 'currentPassword' });
    const problem = passwordProblem(body.newPassword);
    if (problem) return fail(c, 400, problem, { field: 'newPassword' });
    await sql`UPDATE users SET password_hash = ${await hashPassword(body.newPassword as string)}, updated_at = now() WHERE id = ${user.id}`;
    // Log out every other device.
    const keep = hashToken(getCookie(c, COOKIE_NAME) ?? '');
    await sql`DELETE FROM sessions WHERE user_id = ${user.id} AND token_hash <> ${keep}`;
    loginByEmail.reset(user.email);
    return c.json({ ok: true });
  });

  return app;
}
