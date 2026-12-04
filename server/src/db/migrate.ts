import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { assertDatabaseConfig, parseConfig } from '../config.js';
import { createPool } from './pool.js';

function migrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.MIGRATIONS_DIR,
    join(here, '..', '..', 'migrations'),        // server/migrations (src/db -> server) and dist/db -> server
    join(here, '..', '..', '..', 'db', 'migrations'), // repo db/migrations
  ].filter((x): x is string => !!x);
  const found = candidates.find((d) => existsSync(d));
  if (!found) throw new Error('migrations folder not found; run `npm --prefix server run sync-migrations`');
  return found;
}

/** Apply every migration file not yet in schema_migrations, in filename order. Files manage their own BEGIN/COMMIT. */
export async function migrate(pool: pg.Pool, dir = migrationsDir(), log: (m: string) => void = console.log): Promise<string[]> {
  const client = await pool.connect();
  const done: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727272)');
    const has = await client.query(`SELECT to_regclass('public.schema_migrations') AS t`);
    const applied = new Set<string>();
    if (has.rows[0].t) for (const r of (await client.query('SELECT version FROM schema_migrations')).rows) applied.add(r.version);
    const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    for (const f of files) {
      const version = f.replace(/\.sql$/, '');
      if (applied.has(version)) continue;
      log(`applying ${version}`);
      await client.query(readFileSync(join(dir, f), 'utf8'));
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [version]);
      done.push(version);
    }
    if (!done.length) log('nothing to apply');
  } finally {
    await client.query('SELECT pg_advisory_unlock(727272)').catch(() => {});
    client.release();
  }
  return done;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = parseConfig();
  assertDatabaseConfig(config);
  const h = await createPool(config);
  try {
    await migrate(h.pool);
  } finally {
    await h.close();
  }
}
