import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { migratedDb, type Migration } from "./migrate.ts";
import { openDatabase, type SqliteDatabase } from "./sqlite.ts";
import { createTestDb, createTestFileDb } from "./testing.ts";

const MIGRATIONS: Migration[] = [
  {
    name: "0001_items",
    statements: [
      "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT UNIQUE, n INTEGER)",
      "CREATE TABLE parts (item INTEGER REFERENCES items (id) ON DELETE CASCADE)",
    ],
  },
];

describe("statements", () => {
  let db: SqliteDatabase;
  let dispose: () => Promise<void>;
  beforeEach(async () => {
    ({ db, dispose } = await createTestDb());
    await migratedDb(MIGRATIONS)(db);
  });
  afterEach(() => dispose());

  const count = () => db.prepare("SELECT COUNT(*) AS n FROM items").first<number>("n");

  test("report the rows they changed", async () => {
    const insert = await db
      .prepare("INSERT INTO items (name) VALUES (?), (?)")
      .bind("a", "b")
      .run();
    expect(insert.meta).toEqual({ changes: 2, last_row_id: 2 });
    const none = await db.prepare("DELETE FROM items WHERE name = 'zzz'").run();
    expect(none.meta.changes).toBe(0);
    expect((await db.prepare("SELECT * FROM items").all()).meta.changes).toBe(0);
  });

  test("RETURNING gives rows and an honest change count", async () => {
    const sql = "INSERT INTO items (name) VALUES (?) ON CONFLICT DO NOTHING RETURNING id";
    const first = await db.prepare(sql).bind("a").all<{ id: number }>();
    expect(first.results).toEqual([{ id: 1 }]);
    expect(first.meta.changes).toBe(1);
    const second = await db.prepare(sql).bind("a").all();
    expect(second.results).toEqual([]);
    expect(second.meta.changes).toBe(0);
  });

  test("first() gives a row, a column or null", async () => {
    await db.prepare("INSERT INTO items (name, n) VALUES ('a', 7)").run();
    const one = db.prepare("SELECT name, n FROM items WHERE name = ?");
    expect(await one.bind("a").first<{ name: string; n: number }>()).toEqual({ name: "a", n: 7 });
    expect(await one.bind("a").first<number>("n")).toBe(7);
    expect(await one.bind("b").first()).toBeNull();
    await expect(one.bind("a").first("typo")).rejects.toThrow("typo");
  });

  test("bind() makes a copy, so one statement can be reused in a batch", async () => {
    const insert = db.prepare("INSERT INTO items (name) VALUES (?)");
    await db.batch([insert.bind("a"), insert.bind("b")]);
    expect(await count()).toBe(2);
  });

  test("refuse values SQLite can't hold, wrong counts and trailing statements", async () => {
    const select = db.prepare("SELECT ? AS v");
    expect(await select.bind(true).first<number>("v")).toBe(1);
    expect(() => select.bind(undefined)).toThrow(TypeError);
    expect(() => select.bind({})).toThrow(TypeError);
    await expect(select.first()).rejects.toThrow("1 values");
    await expect(db.prepare("DELETE FROM items; DROP TABLE items").run()).rejects.toThrow(
      "one SQL",
    );
    expect(await db.prepare("SELECT 1 AS v; -- done").first<number>("v")).toBe(1);
  });

  test("a batch is all or nothing", async () => {
    const insert = db.prepare("INSERT INTO items (name) VALUES (?)");
    await expect(db.batch([insert.bind("a"), insert.bind("b"), insert.bind("a")])).rejects.toThrow(
      "UNIQUE",
    );
    expect(await count()).toBe(0);
    // And the connection is usable afterwards.
    await insert.bind("a").run();
    expect(await count()).toBe(1);
  });

  test("a batch returns each statement's rows and refuses another database's", async () => {
    await db.prepare("INSERT INTO items (name) VALUES ('a')").run();
    const [a, b] = await db.batch<Record<string, unknown>>([
      db.prepare("SELECT name FROM items"),
      db.prepare("SELECT 1 AS one"),
    ]);
    expect([a?.results, b?.results]).toEqual([[{ name: "a" }], [{ one: 1 }]]);
    const other = await createTestDb();
    await expect(db.batch([other.db.prepare("SELECT 1")])).rejects.toThrow(TypeError);
    await other.dispose();
  });

  test("foreign keys are enforced", async () => {
    await expect(db.prepare("INSERT INTO parts (item) VALUES (99)").run()).rejects.toThrow(
      "FOREIGN KEY",
    );
    await db.prepare("INSERT INTO items (id) VALUES (1)").run();
    await db.prepare("INSERT INTO parts (item) VALUES (1)").run();
    await db.prepare("DELETE FROM items").run();
    expect(await db.prepare("SELECT * FROM parts").first()).toBeNull();
  });

  test("the statement cache has a limit and survives schema changes", async () => {
    const all = db.prepare("SELECT * FROM items");
    await db.prepare("INSERT INTO items (name) VALUES ('a')").run();
    await all.first();
    await db.prepare("ALTER TABLE items ADD COLUMN extra TEXT DEFAULT 'x'").run();
    expect(await all.first<string>("extra")).toBe("x");
    for (let i = 0; i < 500; i++) {
      expect(await db.prepare(`SELECT ${i} AS v`).first<number>("v")).toBe(i);
    }
    expect(await all.first<string>("extra")).toBe("x");
  });
});

describe("a database file", () => {
  let files: Awaited<ReturnType<typeof createTestFileDb>>;
  beforeEach(async () => {
    files = await createTestFileDb();
  });
  afterEach(() => files.dispose());

  test("survives close and reopen; migrations run once", async () => {
    const { db, reopen } = files;
    await migratedDb(MIGRATIONS)(db);
    await db.prepare("INSERT INTO items (name) VALUES ('kept')").run();
    const applied = await db.prepare("SELECT * FROM _migrations").all();
    db.close();

    const again = reopen();
    // A new getter, as in a new process: it must find nothing to do.
    await migratedDb(MIGRATIONS)(again);
    expect((await again.prepare("SELECT * FROM _migrations").all()).results).toEqual(
      applied.results,
    );
    expect(await again.prepare("SELECT name FROM items").first<string>("name")).toBe("kept");
  });

  test("creates missing directories", async () => {
    const path = join(files.dir, "a", "b", "igloo.sqlite");
    openDatabase(path).close();
    expect(existsSync(path)).toBe(true);
  });

  test("backup makes a readable copy while the source stays in use", async () => {
    const { db, dir, reopen } = files;
    await migratedDb(MIGRATIONS)(db);
    const insert = db.prepare("INSERT INTO items (name) VALUES (?)");
    await insert.bind("before").run();
    const second = reopen();
    const to = join(dir, "backups", "copy.sqlite");
    await db.backup(to);
    await second.prepare("INSERT INTO items (name) VALUES ('after')").run();

    const names = async (d: SqliteDatabase) =>
      (await d.prepare("SELECT name FROM items ORDER BY id").all<{ name: string }>()).results.map(
        (r) => r.name,
      );
    let copy = openDatabase(to);
    expect(await names(copy)).toEqual(["before"]);
    copy.close();
    expect(await names(db)).toEqual(["before", "after"]);

    // A later backup replaces it.
    await db.backup(to);
    copy = openDatabase(to);
    expect(await names(copy)).toEqual(["before", "after"]);
    expect(await copy.prepare("PRAGMA integrity_check").first<string>("integrity_check")).toBe(
      "ok",
    );
    copy.close();
  });

  test("processes opening, migrating and writing at once wait for each other", async () => {
    const { path, db } = files;
    const writer = `
      import { openDatabase } from ${JSON.stringify(join(import.meta.dir, "sqlite.ts"))};
      import { migratedDb } from ${JSON.stringify(join(import.meta.dir, "migrate.ts"))};
      const db = openDatabase(${JSON.stringify(path)});
      await migratedDb(${JSON.stringify(MIGRATIONS)})(db);
      await db.prepare("INSERT OR IGNORE INTO items (id, name, n) VALUES (1, 'counter', 0)").run();
      for (let i = 0; i < 100; i++) {
        await db.batch([
          db.prepare("SELECT n FROM items WHERE id = 1"),
          db.prepare("UPDATE items SET n = n + 1 WHERE id = 1"),
        ]);
      }
      db.close();
    `;
    const runs = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "-e", writer], { stderr: "pipe" }),
    );
    for (const run of runs) {
      expect(await new Response(run.stderr).text()).toBe("");
      expect(await run.exited).toBe(0);
    }
    expect(await db.prepare("SELECT n FROM items").first<number>("n")).toBe(400);
  }, 30_000);
});
