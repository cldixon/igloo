/**
 * Databases for tests: the same SQLite adapter the servers run on.
 *
 * The bindings-shaped helpers at the end are for code that still expects
 * Cloudflare's types. They go away with the last R2 test.
 */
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

/** A Workers runtime type where the importing package declares it, and `any` elsewhere. */
type Ambient<Name extends string> = typeof globalThis extends {
  [K in Name]: { prototype: infer T };
}
  ? T
  : any;
type D1Database = Ambient<"D1Database">;
type R2Bucket = Ambient<"R2Bucket">;

/** createTestDb under its old name, typed as a D1 binding. */
export async function createTestD1(): Promise<{ db: D1Database; dispose: () => Promise<void> }> {
  const { db, dispose } = await createTestDb();
  return { db: db as unknown as D1Database, dispose };
}

/** A SQLite database, plus an R2 bucket from Miniflare for code not yet on @igloo/storage. */
export async function createTestBindings(): Promise<{
  db: D1Database;
  bucket: R2Bucket;
  dispose: () => Promise<void>;
}> {
  const { Miniflare } = await import("miniflare");
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    r2Buckets: ["DATA"],
  });
  const bucket = nativeBodies(await mf.getR2Bucket("DATA")) as unknown as R2Bucket;
  const { db, dispose } = await createTestD1();
  return {
    db,
    bucket,
    async dispose() {
      await dispose();
      await mf.dispose();
    },
  };
}

/**
 * Miniflare hands back object bodies as proxied streams that Bun's Response
 * can't consume. Re-wrap each object fetched with get() so its body is a
 * native stream, as it is in the Workers runtime.
 */
function nativeBodies(bucket: any) {
  return new Proxy(bucket, {
    get(target, prop, receiver) {
      if (prop !== "get") {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (key: string, options?: unknown) => {
        const object = await (options ? target.get(key, options) : target.get(key));
        if (!object || !("arrayBuffer" in object)) return object;
        const bytes = await object.arrayBuffer();
        return {
          key: object.key,
          version: object.version,
          size: object.size,
          etag: object.etag,
          httpEtag: object.httpEtag,
          uploaded: object.uploaded,
          httpMetadata: object.httpMetadata,
          customMetadata: object.customMetadata,
          range: object.range,
          checksums: object.checksums,
          storageClass: object.storageClass,
          get body() {
            return new Blob([bytes]).stream();
          },
          bodyUsed: false,
          arrayBuffer: async () => bytes,
          text: async () => new TextDecoder().decode(bytes),
          json: async () => JSON.parse(new TextDecoder().decode(bytes)),
          blob: async () => new Blob([bytes]),
          writeHttpMetadata: (headers: Headers) => {
            const m = object.httpMetadata ?? {};
            if (m.contentType) headers.set("content-type", m.contentType);
          },
        };
      };
    },
  });
}
