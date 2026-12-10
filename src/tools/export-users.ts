// Exports every account as CSV (email, sign-up date, membership), for support or announcements.
// Run it on the VPS, from the backend folder, and save the output to a file:
//   docker compose exec -T api node src/tools/export-users.ts > users.csv
//   docker compose exec -T api node src/tools/export-users.ts --members > members.csv      (active members only)
//   docker compose exec -T api node src/tools/export-users.ts --emails-only > emails.txt   (one email per line)
// The file holds personal data: keep it private and delete it when you are done.
import { connect } from '../db.ts';

const args = new Set(process.argv.slice(2));
const unknown = [...args].filter((a) => a !== '--members' && a !== '--emails-only');
if (unknown.length) {
  console.error(`Unknown option ${unknown.join(' ')}. Usage: node src/tools/export-users.ts [--members] [--emails-only]`);
  process.exit(1);
}
const membersOnly = args.has('--members');
const emailsOnly = args.has('--emails-only');

type Row = {
  email: string;
  created_at: Date;
  status: string | null;
  plan: string | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean | null;
  has_access: boolean;
};

const sql = connect(process.env.DATABASE_URL!, { max: 1 });
// Per user, the same subscription the account page shows: one that grants access if any, else the latest.
const rows = await sql<Row[]>`
  SELECT u.email, u.created_at, s.status, s.plan, s.current_period_end, s.cancel_at_period_end,
         COALESCE(s.status IN ('active', 'trialing') AND s.current_period_end > now(), false) AS has_access
  FROM users u
  LEFT JOIN LATERAL (
    SELECT status, plan, current_period_end, cancel_at_period_end
    FROM subscriptions WHERE user_id = u.id
    ORDER BY (status IN ('active', 'trialing') AND current_period_end > now()) DESC, created_at DESC
    LIMIT 1
  ) s ON true
  ORDER BY u.created_at`;
await sql.end();

const list = membersOnly ? rows.filter((r) => r.has_access) : rows;
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : '');
// Quote every field, and stop spreadsheet apps from running a value as a formula.
const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;

const out: string[] = [];
// --emails-only gives the exact addresses (for pasting into an email tool), so no spreadsheet guard there.
if (emailsOnly) {
  for (const r of list) out.push(r.email);
} else {
  out.push(['email', 'signed_up', 'member', 'status', 'plan', 'paid_until', 'renews'].join(','));
  for (const r of list)
    out.push(
      [
        r.email,
        day(r.created_at),
        r.has_access ? 'yes' : 'no',
        r.status ?? 'none',
        r.plan ?? '',
        day(r.current_period_end),
        // Only a current membership that has not been cancelled renews; ended ones never do.
        r.status ? (r.has_access && !r.cancel_at_period_end ? 'yes' : 'no') : '',
      ]
        .map(cell)
        .join(','),
    );
}
process.stdout.write(out.join('\n') + '\n');
// The count goes to stderr, so it shows on screen but not inside the saved file.
console.error(`${list.length} ${membersOnly ? 'active member' : 'account'}${list.length === 1 ? '' : 's'} exported.`);
