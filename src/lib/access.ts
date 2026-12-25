// Who may see the data: a user with a subscription that is active (or trialing) and not past its paid period.
import type { Sql } from '../db.ts';

export type SubscriptionRow = {
  id: string;
  status: string;
  plan: string | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  canceled_at: Date | null;
  /** stripe | crypto */
  provider: string;
};

const ACCESS_STATUSES = ['active', 'trialing'];

export const grantsAccess = (s: SubscriptionRow | null, now = new Date()) =>
  !!s && ACCESS_STATUSES.includes(s.status) && !!s.current_period_end && s.current_period_end > now;

/** The subscription to show for a user: one that grants access if any, otherwise the most recent. */
export async function currentSubscription(sql: Sql, userId: string): Promise<SubscriptionRow | null> {
  const rows = await sql<SubscriptionRow[]>`
    SELECT id, status, plan, current_period_end, cancel_at_period_end, canceled_at, provider
    FROM subscriptions WHERE user_id = ${userId}
    ORDER BY (status IN ('active', 'trialing') AND current_period_end > now()) DESC, created_at DESC
    LIMIT 1`;
  return rows[0] ?? null;
}

export async function hasAccess(sql: Sql, userId: string): Promise<boolean> {
  return grantsAccess(await currentSubscription(sql, userId));
}

/** Everyone who has access right now (same rule as grantsAccess), with the plan and paid-until date. */
export async function activeMembers(sql: Sql) {
  return sql<{ email: string; plan: string | null; current_period_end: Date }[]>`
    SELECT u.email, s.plan, s.current_period_end
    FROM users u
    JOIN LATERAL (
      SELECT plan, current_period_end FROM subscriptions
      WHERE user_id = u.id AND status IN ('active', 'trialing') AND current_period_end > now()
      ORDER BY current_period_end DESC
      LIMIT 1
    ) s ON true
    ORDER BY u.email`;
}
