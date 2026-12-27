import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { allowUploads, NotFoundError, openStore, ReadOnlyError, StorageError } from "./index.ts";
import { startS3Server, type TestBucket, type TestS3Server } from "./testing.ts";

const MiB = 1024 * 1024;
let server: TestS3Server;
let files: TestBucket;

beforeAll(async () => {
  server = await startS3Server();
  files = await server.createBucket();
  await files.put({
    "a.txt": "hello",
    "flows/2026/may.csv": "a,b\n",
    "flows/2026/june.csv": "a,b\n1,2\n",
    "flows/README.md": "# Flows",
    "flows/.DS_Store": "junk",
    "flows/sp ace/ü+&#?%.csv": "x",
    "flows-old/x.csv": "x",
  });
});
afterAll(() => server?.stop());

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error) => error as StorageError,
  );
const keys = (page: { objects: { key: string }[] }) => page.objects.map((o) => o.key);

describe("reading", () => {
  test("head, read and get", async () => {
    const { store } = files;
    expect(await store.head("a.txt")).toMatchObject({
      size: 5,
      etag: expect.stringMatching(/^".+"$/),
      lastModified: expect.any(Date),
    });
    expect(new TextDecoder().decode(await store.read("a.txt", 1, 3))).toBe("ell");
    expect(new TextDecoder().decode(await store.read("a.txt", 0, 100))).toBe("hello");
    expect(await store.read("a.txt", 50, 10)).toHaveLength(0);

    const whole = await store.get("a.txt");
    expect([whole.status, await whole.text()]).toEqual([200, "hello"]);
    const tail = await store.get("a.txt", { range: { suffix: 2 } });
    expect([tail.status, tail.headers.get("content-range")]).toEqual([206, "bytes 3-4/5"]);
    expect(await tail.text()).toBe("lo");
    const past = await store.get("a.txt", { range: { first: 9 } });
    expect(past.status).toBe(416);
    await past.body?.cancel();
  });

  test("odd names work, in links too", async () => {
    const key = "flows/sp ace/ü+&#?%.csv";
    expect((await files.store.head(key)).size).toBe(1);
    expect(await (await fetch(await files.store.signGet(key, 60))).text()).toBe("x");
  });

  test("a body can be abandoned, and a read called off", async () => {
    await files.put({ big: randomBytes(4 * MiB) });
    for (let i = 0; i < 30; i++) await (await files.store.get("big")).body!.cancel();
    const abort = new AbortController();
    const res = await files.store.get("big", { signal: abort.signal });
    abort.abort();
    expect(await failure(res.arrayBuffer())).toBeInstanceOf(Error);
    expect((await files.store.head("big")).size).toBe(4 * MiB);
  });

  test("a signed link is for one key and one method, and says to save the file", async () => {
    const url = new URL(await files.store.signGet("a.txt", 60));
    const res = await fetch(url, { headers: { range: "bytes=1-2" } });
    expect([res.status, await res.text()]).toEqual([206, "el"]);
    expect(res.headers.get("content-disposition")).toContain('attachment; filename="a.txt"');
    expect((await fetch(url, { method: "PUT", body: "x" })).status).toBe(403);
    url.pathname = url.pathname.replace("a.txt", "flows/README.md");
    expect((await fetch(url)).status).toBe(403);
  });
});

describe("listing", () => {
  test("everything under a folder, page by page, without what isn't a file", async () => {
    const all = [];
    let cursor: string | undefined;
    do {
      const page = await files.store.list({ folder: "flows/", limit: 2, cursor });
      all.push(...keys(page));
      cursor = page.cursor;
    } while (cursor);
    expect(all).toEqual([
      "flows/2026/june.csv",
      "flows/2026/may.csv",
      "flows/README.md",
      "flows/sp ace/ü+&#?%.csv",
    ]);
  });

  test("one level", async () => {
    const root = await files.store.list({ level: true });
    expect(root.folders).toEqual(["flows-old/", "flows/"]);
    expect(keys(root)).toContain("a.txt");
    const flows = await files.store.list({ folder: "flows/", level: true });
    expect(flows.folders).toEqual(["flows/2026/", "flows/sp ace/"]);
    expect(keys(flows)).toEqual(["flows/README.md"]);
    expect(
      keys(await files.store.list({ folder: "flows/", startsWith: "R", level: true })),
    ).toEqual(["flows/README.md"]);
  });

  test("a folder has to be one", async () => {
    for (const folder of ["flows", "../", "/", "a//"]) {
      expect((await failure(files.store.list({ folder }))).code).toBe("InvalidKey");
    }
  });
});

test("a prefix is all there is", async () => {
  const inner = openStore({ ...files.connection, prefix: "flows/" });
  expect((await inner.head("README.md")).size).toBe(7);
  expect((await inner.list({ level: true })).folders).toEqual(["2026/", "sp ace/"]);
  for (const key of ["../a.txt", "a/../../a.txt", "/a.txt", "", "a//b", "./a", "a\\b", "a\nb"]) {
    expect((await failure(inner.head(key))).code).toBe("InvalidKey");
    expect((await failure(inner.signGet(key, 60))).code).toBe("InvalidKey");
  }
});

describe("writing", () => {
  test("a PUT link takes only the size it was signed for", async () => {
    const url = await files.store.signPut("up.txt", 3, 60);
    expect((await fetch(url, { method: "PUT", body: "four" })).ok).toBe(false);
    expect((await fetch(url, { method: "PUT", body: "abc" })).status).toBe(200);
    expect((await files.store.head("up.txt")).size).toBe(3);
  });

  test("multipart, completed out of order", async () => {
    const parts = [randomBytes(5 * MiB), randomBytes(1000)];
    const id = await files.store.createMultipart("large");
    const done = [];
    for (const [i, body] of parts.entries()) {
      const url = await files.store.signPart("large", { id, n: i + 1, size: body.length }, 60);
      const res = await fetch(url, { method: "PUT", body });
      expect(res.status).toBe(200);
      done.unshift({ n: i + 1, etag: res.headers.get("etag")! });
    }
    await files.store.completeMultipart("large", id, done);
    expect(await files.store.read("large", 0, 6 * MiB)).toEqual(
      new Uint8Array(Buffer.concat(parts)),
    );
  });

  test("a read-only connection sends no write of any kind", async () => {
    const sent: string[] = [];
    const proxy = Bun.serve({
      port: 0,
      fetch(req) {
        sent.push(req.method);
        return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      },
    });
    const store = openStore({
      ...files.connection,
      endpoint: `http://127.0.0.1:${proxy.port}`,
      access: "read",
    });
    const writes = [
      store.signPut("x", 1, 60),
      store.createMultipart("x"),
      store.signPart("x", { id: "1", n: 1, size: 1 }, 60),
      store.completeMultipart("x", "1", [{ n: 1, etag: "e" }]),
      store.setCorsRule({} as never),
    ];
    for (const write of writes) expect(await failure(write)).toBeInstanceOf(ReadOnlyError);
    expect(await allowUploads(store, "https://data.example.com", true)).toBeObject();
    expect(sent.filter((method) => method !== "GET")).toEqual([]);
    await proxy.stop(true);
    // Nothing in a store deletes, whatever the access.
    expect(Object.keys(files.store).filter((name) => /delete|remove|abort/i.test(name))).toEqual(
      [],
    );
  });

  test("a bucket without CORS rules gets one, and someone's own are left alone", async () => {
    const { store } = await server.createBucket();
    const [mine, other] = ["https://data.example.com", "https://elsewhere.example.com"];
    expect(await allowUploads(store, mine, false)).toBeUndefined();
    expect(await store.hasCorsRules()).toBe(false);
    expect(await allowUploads(store, mine, true)).toBeUndefined();
    expect(await store.hasCorsRules()).toBe(true);
    expect(await allowUploads(store, mine, true)).toBeUndefined();
    expect(await allowUploads(store, other, true)).toMatchObject({ AllowedOrigins: [other] });
    expect(await allowUploads(store, mine, false)).toBeUndefined();
  });
});

describe("errors", () => {
  test("say what is missing", async () => {
    expect(await failure(files.store.head("nope"))).toBeInstanceOf(NotFoundError);
    expect(await failure(files.store.get("nope"))).toBeInstanceOf(NotFoundError);
    const gone = openStore({ ...files.connection, bucket: "nope" });
    const error = await failure(gone.list());
    expect(error.code).toBe("NoSuchBucket");
    expect(error).not.toBeInstanceOf(NotFoundError);
  });

  test("never carry a key, a signature or an address", async () => {
    const { accessKeyId } = files.connection;
    const wrong = openStore({ ...files.connection, secretAccessKey: "wrong-secret-value" });
    const nowhere = openStore({ ...files.connection, endpoint: "http://127.0.0.1:1" });
    for (const store of [wrong, nowhere]) {
      for (const run of [store.head, store.get, () => store.list()]) {
        const error = await failure(run("a.txt"));
        expect(error).toBeInstanceOf(StorageError);
        const seen = inspect(error, { depth: 9 }) + JSON.stringify(error) + String(error.cause);
        for (const secret of [accessKeyId, "wrong-secret", "Signature=", "127.0.0.1"]) {
          expect(seen).not.toContain(secret);
        }
      }
    }
    expect(inspect(files.store, { depth: 9, showHidden: true })).not.toContain(accessKeyId);
    expect((await failure(nowhere.list())).code).toBe("ECONNREFUSED");
    expect((await failure(wrong.list())).code).toBe("SignatureDoesNotMatch");
  });
});
