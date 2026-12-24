/** The instance's database on Cloudflare, against the SQLite of a real Durable Object. */
import { Miniflare, type MiniflareOptions } from "miniflare";
import { expect, test } from "bun:test";
import { join } from "node:path";

/** Runs inside the Durable Object: `db` does here what sqlite.test.ts asks of the container's. */
const WORKER = `
import { DurableObject } from "cloudflare:workers";
import { durableDatabase } from "@igloo/platform/durable";
import { migratedDb } from "@igloo/platform";

const said = (work) => work.then(() => "allowed", (error) => error.name + ": " + error.message);

export class Database extends DurableObject {
  async fetch() {
    const db = durableDatabase(this.ctx.storage);
    const migrations = [{ name: "0001", statements: [
      "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT UNIQUE, n INTEGER)",
      "CREATE TABLE parts (item INTEGER REFERENCES items (id) ON DELETE CASCADE)",
    ] }];
    await migratedDb(migrations)(db);
    await migratedDb(migrations)(db);
    const insert = db.prepare("INSERT INTO items (name) VALUES (?) ON CONFLICT DO NOTHING RETURNING id");
    const strict = db.prepare("INSERT INTO items (name) VALUES (?)");
    const out = {};
    out.two = (await db.prepare("INSERT INTO items (name, n) VALUES (?, ?), (?, ?)").bind("a", 7, "b", null).run()).meta;
    out.none = (await db.prepare("DELETE FROM items WHERE name = 'zzz'").run()).meta.changes;
    out.select = (await db.prepare("SELECT * FROM items").all()).meta.changes;
    out.returning = await insert.bind("c").all();
    out.conflict = await insert.bind("c").all();
    out.row = await db.prepare("SELECT name, n FROM items WHERE name = ?").bind("a").first();
    out.column = await db.prepare("SELECT n FROM items WHERE name = ?").bind("a").first("n");
    out.missing = await db.prepare("SELECT n FROM items WHERE name = ?").bind("q").first();
    out.typo = await said(db.prepare("SELECT n FROM items").first("typo"));
    out.failedBatch = await said(db.batch([strict.bind("d"), strict.bind("e"), strict.bind("a")]));
    out.count = await db.prepare("SELECT COUNT(*) AS n FROM items").first("n");
    out.batch = (await db.batch([strict.bind("d"), db.prepare("SELECT 1 AS one")])).map((r) => r.results);
    out.orphan = await said(db.prepare("INSERT INTO parts (item) VALUES (99)").run());
    await db.prepare("INSERT INTO parts (item) VALUES (1)").run();
    await db.prepare("DELETE FROM items WHERE id = 1").run();
    out.cascade = await db.prepare("SELECT * FROM parts").first();
    out.boolean = await db.prepare("SELECT ? AS v").bind(true).first("v");
    try { strict.bind(undefined); } catch (error) { out.unbindable = error.name; }
    return Response.json(out);
  }
}
export default { fetch: (request, env) => env.DB.get(env.DB.idFromName("x")).fetch(request) };
`;

test("statements and batches behave as on bun:sqlite", async () => {
  const entry = join(import.meta.dir, "durable-worker.js");
  const built = await Bun.build({
    entrypoints: [entry],
    files: { [entry]: WORKER },
    format: "esm",
    external: ["cloudflare:workers", "node:*"],
  });
  const contents = await built.outputs[0]!.text();
  const mf = new Miniflare({
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: "db",
          compatibilityDate: "2026-09-08",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents } },
          },
          exports: { Database: { type: "durable-object", storage: "sqlite" } },
          env: { DB: { type: "durable-object", worker: "db", exportName: "Database" } },
        },
      },
    ],
  } as MiniflareOptions);
  try {
    const out = await (await fetch(await mf.ready)).json();
    expect(out).toEqual({
      two: { changes: 2, last_row_id: 2 },
      none: 0,
      select: 0,
      returning: expect.objectContaining({
        results: [{ id: 3 }],
        meta: { changes: 1, last_row_id: 3 },
      }),
      conflict: expect.objectContaining({
        results: [],
        meta: expect.objectContaining({ changes: 0 }),
      }),
      row: { name: "a", n: 7 },
      column: 7,
      missing: null,
      typo: expect.stringContaining("typo"),
      failedBatch: expect.stringContaining("UNIQUE"),
      count: 3,
      batch: [[], [{ one: 1 }]],
      orphan: expect.stringContaining("FOREIGN KEY"),
      cascade: null,
      boolean: 1,
      unbindable: "TypeError",
    });
  } finally {
    await mf.dispose();
  }
}, 30_000);
