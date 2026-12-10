// Sets a new password for a member and logs them out everywhere. There are no reset emails yet,
// so this is how support resets a forgotten password:
//   docker compose exec api node src/tools/set-password.ts someone@example.com 'their new password'
import { connect } from '../db.ts';
import { hashPassword, normalizeEmail, passwordProblem } from '../lib/password.ts';

const [emailArg, password] = process.argv.slice(2);
const email = normalizeEmail(emailArg);
const problem = passwordProblem(password);
if (!email || problem) {
  console.error(`Usage: node src/tools/set-password.ts <email> <new password>${problem && email ? `\n${problem}` : ''}`);
  process.exit(1);
}
const sql = connect(process.env.DATABASE_URL!, { max: 1 });
const rows = await sql`UPDATE users SET password_hash = ${await hashPassword(password!)}, updated_at = now() WHERE email = ${email} RETURNING id`;
if (rows.length) await sql`DELETE FROM sessions WHERE user_id = ${rows[0]!.id}`;
console.log(rows.length ? `Password changed for ${email}. They have been logged out everywhere.` : `No account with ${email}.`);
await sql.end();
