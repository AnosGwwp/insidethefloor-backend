import { readdir, readFile } from 'node:fs/promises';
import postgres from 'postgres';

export type Sql = postgres.Sql;

export function connect(url: string, options: postgres.Options<{}> = {}): Sql {
  return postgres(url, { max: 10, onnotice: () => {}, ...options });
}

const MIGRATIONS_DIR = new URL('./migrations/', import.meta.url);

/** Runs every .sql file in src/migrations that has not run yet, in name order, each in its own transaction. */
export async function migrate(sql: Sql, log: (msg: string) => void = console.log): Promise<string[]> {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, ran_at timestamptz NOT NULL DEFAULT now())`;
  const done = new Set((await sql<{ name: string }[]>`SELECT name FROM schema_migrations`).map((r) => r.name));
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const text = await readFile(new URL(file, MIGRATIONS_DIR), 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
    });
    log(`migration ${file} applied`);
    ran.push(file);
  }
  return ran;
}
