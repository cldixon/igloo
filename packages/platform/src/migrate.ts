import type { SqlDatabase } from "./sql.ts";

/**
 * A schema change. Never edit or reorder one that has shipped; add a new one.
 * Migrations only add: a server can roll back to an older version, its database
 * can't. One SQL statement per array entry.
 */
export type Migration = { name: string; statements: string[] };

/**
 * Bring the database up to date with MIGRATIONS.
 *
 * Owners never run a migration command: the server applies whatever is pending
 * when it starts. Each migration is one transaction that begins by recording its
 * own name, so if two processes race, the loser's fails on the primary key and
 * rolls back without touching the schema.
 */
export async function migrate(db: SqlDatabase, migrations: Migration[]): Promise<string[]> {
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
    )
    .run();

  const { results } = await db.prepare("SELECT name FROM _migrations").all<{ name: string }>();
  const applied = new Set(results.map((r) => r.name));
  const newlyApplied: string[] = [];

  for (const migration of migrations) {
    if (applied.has(migration.name)) continue;
    try {
      await db.batch([
        db
          .prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)")
          .bind(migration.name, new Date().toISOString()),
        ...migration.statements.map((sql) => db.prepare(sql)),
      ]);
      newlyApplied.push(migration.name);
    } catch (error) {
      const row = await db
        .prepare("SELECT 1 FROM _migrations WHERE name = ?")
        .bind(migration.name)
        .first();
      // Another process applied it first. Anything else is a real failure.
      if (!row) throw error;
    }
  }
  return newlyApplied;
}
