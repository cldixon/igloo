/** Databases for tests: the same SQLite adapter the servers run on. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, type SqliteDatabase } from "./sqlite.ts";

/** An empty in-memory database. Call dispose() in afterEach. */
export async function createTestDb(): Promise<{
  db: SqliteDatabase;
  dispose: () => Promise<void>;
}> {
  const db = openDatabase(":memory:");
  return { db, dispose: async () => db.close() };
}

/**
 * An empty database in a temporary directory, for tests about restarts,
 * backups or several connections. `reopen()` opens the same file again (close
 * the earlier one first to act out a restart); dispose() closes everything
 * opened here and deletes the directory.
 */
export async function createTestFileDb(): Promise<{
  db: SqliteDatabase;
  dir: string;
  path: string;
  reopen: () => SqliteDatabase;
  dispose: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "igloo-db-"));
  const path = join(dir, "igloo.sqlite");
  const opened: SqliteDatabase[] = [];
  const reopen = () => {
    const db = openDatabase(path);
    opened.push(db);
    return db;
  };
  return {
    db: reopen(),
    dir,
    path,
    reopen,
    async dispose() {
      for (const db of opened) db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
