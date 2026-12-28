import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import postgres from 'postgres';

const migrations = resolve(__dirname, '../migrations');

async function migrate(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');

  const files = (await readdir(migrations))
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  if (!files.length) throw new Error('No numbered migrations found');

  const db = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    const applied = await db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(1647404143)`;
      await tx`
        CREATE TABLE IF NOT EXISTS clipflow_schema_migrations (
          filename text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `;
      const ledger = await tx<{ filename: string }[]>`
        SELECT filename FROM clipflow_schema_migrations ORDER BY filename
      `;
      if (ledger.some(({ filename }, index) => filename !== files[index])) {
        throw new Error(
          'Database migration history does not match this release',
        );
      }
      if (!ledger.length) {
        const [schema] = await tx<{ initialized: boolean }[]>`
          SELECT to_regclass('public.works') IS NOT NULL AS initialized
        `;
        if (schema.initialized) {
          throw new Error(
            'Existing ClipFlow database has no migration history',
          );
        }
      }

      const pending = files.slice(ledger.length);
      for (const filename of pending) {
        const sql = await readFile(join(migrations, filename), 'utf8');
        await tx.unsafe(sql).simple();
        await tx`INSERT INTO clipflow_schema_migrations (filename) VALUES (${filename})`;
      }
      return pending;
    });
    console.log(
      applied.length
        ? `Applied: ${applied.join(', ')}`
        : 'Database is up to date',
    );
  } finally {
    await db.end();
  }
}

void migrate().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : 'Database migration failed',
  );
  process.exitCode = 1;
});
