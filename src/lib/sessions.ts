// Login sessions: a random token in an HttpOnly cookie; the database keeps only its SHA-256.
import { createHash, randomBytes } from 'node:crypto';
import type { Sql } from '../db.ts';

export type User = {
  id: string;
  email: string;
  stripe_customer_id: string | null;
  created_at: Date;
};

export const COOKIE_NAME = 'itp_session';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function createSession(
  sql: Sql,
  userId: string,
  days: number,
  meta: { userAgent?: string; ip?: string } = {},
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + days * 86_400_000);
  await sql`
    INSERT INTO sessions (token_hash, user_id, expires_at, user_agent, ip)
    VALUES (${hashToken(token)}, ${userId}, ${expiresAt}, ${meta.userAgent?.slice(0, 300) ?? null}, ${meta.ip ?? null})`;
  return { token, expiresAt };
}

export async function userForToken(sql: Sql, token: string): Promise<User | null> {
  if (!token || token.length > 100) return null;
  const rows = await sql<User[]>`
    SELECT u.id, u.email, u.stripe_customer_id, u.created_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ${hashToken(token)} AND s.expires_at > now()`;
  return rows[0] ?? null;
}

export async function deleteSession(sql: Sql, token: string) {
  await sql`DELETE FROM sessions WHERE token_hash = ${hashToken(token)}`;
}

export async function deleteExpiredSessions(sql: Sql) {
  await sql`DELETE FROM sessions WHERE expires_at <= now()`;
}
