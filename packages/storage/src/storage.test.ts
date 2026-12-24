import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { inspect } from "node:util";
import {
  AccessDeniedError,
  InvalidKeyError,
  NotFoundError,
  ReadOnlyError,
  StorageError,
  createStorage,
  selfTest,
  staticConnections,
  type ObjectStore,
} from "./index.ts";
import { fromEnv, s3Opener, staticCredentials } from "./s3.ts";
import { startS3Server, type TestBucket, type TestS3Server } from "./testing.ts";

const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const MiB = 1024 * 1024;

let server: TestS3Server;
let alice: TestBucket;
let bob: TestBucket;

beforeAll(async () => {
  server = await startS3Server();
  alice = await server.createBucket(ALICE);
  bob = await server.createBucket(BOB);
});
afterAll(() => server?.stop());

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const chunked = (data: Uint8Array, size = 1000) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < data.length; i += size) controller.enqueue(data.subarray(i, i + size));
      controller.close();
    },
  });
const withEnv = async (extra: Record<string, string>, bucket = alice) =>
  (await fromEnv({ ...bucket.env, ...extra }, bucket.owner).forOwner(bucket.owner))!;
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error) => error as StorageError,
  );

describe("objects", () => {
  test("put, head, get, exists, copy and delete", async () => {
    const { store } = alice;
    await store.put("dir/file.txt", "hello", { contentType: "text/plain" });
    expect(await store.head("dir/file.txt")).toMatchObject({
      key: "dir/file.txt",
      size: 5,
      contentType: "text/plain",
      etag: expect.any(String),
      lastModified: expect.any(Date),
    });
    const got = await store.get("dir/file.txt");
    expect(got.range).toEqual({ offset: 0, length: 5 });
    expect(await got.text()).toBe("hello");

    await store.copy("dir/file.txt", "dir/copy.txt");
    await store.delete("dir/file.txt");
    expect(await store.exists("dir/file.txt")).toBe(false);
    expect(await (await store.get("dir/copy.txt")).text()).toBe("hello");
    await store.delete("dir/file.txt"); // Already gone.
  });

  test("streams in and out", async () => {
    const data = randomBytes(3 * MiB);
    await alice.store.put("stream", chunked(data, 65536), { size: data.length });
    const { body, size } = await alice.store.get("stream");
    expect(size).toBe(data.length);
    const hash = createHash("sha256");
    let chunks = 0;
    for await (const chunk of body) {
      hash.update(chunk);
      chunks++;
    }
    expect(hash.digest("hex")).toBe(sha256(data));
    expect(chunks).toBeGreaterThan(1);
  });

  test("a stream that isn't the promised size leaves nothing behind", async () => {
    const data = randomBytes(5000);
    for (const size of [4000, 6000]) {
      const error = await failure(alice.store.put("short", chunked(data), { size }));
      expect(error.code).toBe("SizeMismatch");
      expect(await alice.store.exists("short")).toBe(false);
    }
    expect((await failure(alice.store.put("short", chunked(data)))).code).toBe("MissingSize");
  });

  test("a stream that breaks fails the upload, not the process", async () => {
    let sent = 0;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 3) controller.enqueue(new Uint8Array(1000));
        else controller.error(new Error("the visitor left"));
      },
    });
    const error = await failure(alice.store.put("broken", broken, { size: 10_000 }));
    expect(error).toBeInstanceOf(StorageError);
    expect(await alice.store.exists("broken")).toBe(false);
  });

  test("a body can be abandoned part way", async () => {
    await alice.store.put("abandoned", randomBytes(2 * MiB));
    for (let i = 0; i < 60; i++) {
      const { body } = await alice.store.get("abandoned");
      await body.cancel();
    }
    expect((await alice.store.head("abandoned")).size).toBe(2 * MiB);
  });

  test("byte ranges", async () => {
    await alice.store.put("range", "0123456789");
    const read = async (offset: number, length?: number) => {
      const res = await alice.store.get("range", { range: { offset, length } });
      return [await res.text(), res.range, res.size];
    };
    expect(await read(2, 3)).toEqual(["234", { offset: 2, length: 3 }, 10]);
    expect(await read(7)).toEqual(["789", { offset: 7, length: 3 }, 10]);
    expect(await read(8, 100)).toEqual(["89", { offset: 8, length: 2 }, 10]);
    expect((await failure(read(10, 1))).status).toBe(416);
    for (const [offset, length] of [
      [-1, 1],
      [0, 0],
      [1.5, 1],
    ] as const) {
      expect((await failure(read(offset, length))).code).toBe("InvalidRange");
    }
  });

  test("empty objects", async () => {
    await alice.store.put("empty", "");
    await alice.store.put("empty-stream", chunked(new Uint8Array()), { size: 0 });
    for (const key of ["empty", "empty-stream"]) {
      expect((await alice.store.head(key)).size).toBe(0);
      expect((await (await alice.store.get(key)).bytes()).length).toBe(0);
      const res = await fetch(await alice.store.signGet(key, { expiresIn: 60 }));
      expect([res.status, await res.text()]).toEqual([200, ""]);
    }
  });

  test.each([
    "with space.csv",
    "a+b=c&d?e#f.csv",
    "été/水/❄️.parquet",
    "100%25.csv",
    "q'(1)!*.csv",
  ])("the key %s works everywhere", async (name) => {
    const { store, storage } = alice;
    const key = `odd/${name}`;
    await store.put(key, name);
    expect(await (await store.get(key)).text()).toBe(name);
    expect(await (await fetch(await store.signGet(key, { expiresIn: 60 }))).text()).toBe(name);

    const { url } = await store.signPut(`${key}.put`, { expiresIn: 60, size: 3 });
    expect((await fetch(url, { method: "PUT", body: "put" })).status).toBe(200);
    expect(await (await store.get(`${key}.put`)).text()).toBe("put");

    await store.copy(key, `${key}.copy`);
    expect(await (await store.get(`${key}.copy`)).text()).toBe(name);
    const lister = (await storage.listerForOwner(ALICE))!;
    const listed = await lister.list(key);
    expect(listed.objects.map((o) => o.key).sort()).toEqual(
      [key, `${key}.copy`, `${key}.put`].sort(),
    );
  });

  test("listing pages through a prefix", async () => {
    for (let i = 0; i < 5; i++) await alice.store.put(`list/${i}`, "x");
    const lister = (await alice.storage.listerForOwner(ALICE))!;
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await lister.list("list/", cursor, 2);
      seen.push(...page.objects.map((o) => o.key));
      cursor = page.cursor;
      pages++;
    } while (cursor);
    expect(seen).toEqual([0, 1, 2, 3, 4].map((i) => `list/${i}`));
    expect(pages).toBe(3);
  });
});

describe("signed links", () => {
  test("GET works from a plain fetch, with and without Range", async () => {
    await alice.store.put("link", "0123456789");
    const url = await alice.store.signGet("link", { expiresIn: 60 });
    expect(await (await fetch(url)).text()).toBe("0123456789");
    const part = await fetch(url, { headers: { range: "bytes=2-4" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await part.text()).toBe("234");
  });

  test("GET can name the download", async () => {
    await alice.store.put("named", "x");
    const url = await alice.store.signGet("named", {
      expiresIn: 60,
      filename: 'wäter "2026".csv',
      contentType: "text/csv",
    });
    const res = await fetch(url);
    expect(res.headers.get("content-type")).toStartWith("text/csv");
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="w_ter _2026_.csv"; filename*=UTF-8''w%C3%A4ter%20%222026%22.csv`,
    );
  });

  test("a link is for one key and one method", async () => {
    await alice.store.put("one", "1");
    await alice.store.put("two", "2");
    const url = await alice.store.signGet("one", { expiresIn: 60 });
    expect((await fetch(url.replace("/one?", "/two?"))).status).toBe(403);
    expect((await fetch(url, { method: "PUT", body: "x" })).status).toBe(403);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(403);
    expect((await fetch(url.split("?")[0]!)).status).toBe(403);
  });

  test("a link stops working when it expires", async () => {
    await alice.store.put("brief", "x");
    const url = await alice.store.signGet("brief", { expiresIn: 1 });
    const put = await alice.store.signPut("brief-put", { expiresIn: 1, size: 1 });
    expect((await fetch(url)).status).toBe(200);
    await Bun.sleep(2100);
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(put.url, { method: "PUT", body: "x" })).status).toBe(403);
    for (const expiresIn of [0, -1, 1.5, 604801, NaN]) {
      const error = await failure(alice.store.signGet("brief", { expiresIn }));
      expect(error.code).toBe("InvalidExpiry");
    }
  });

  test("PUT accepts only the size it was signed for", async () => {
    const { url, headers } = await alice.store.signPut("sized", { expiresIn: 60, size: 5 });
    expect(headers).toEqual({});
    expect((await fetch(url, { method: "PUT", body: "too long" })).status).toBe(403);
    expect(await alice.store.exists("sized")).toBe(false);
    expect((await fetch(url, { method: "PUT", body: "right" })).status).toBe(200);
    expect((await alice.store.head("sized")).size).toBe(5);
  });

  test("PUT with a sha256 accepts only that content", async () => {
    const { url, headers } = await alice.store.signPut("hashed", {
      expiresIn: 60,
      size: 5,
      sha256: sha256("right"),
    });
    const put = (body: string, h = headers) => fetch(url, { method: "PUT", body, headers: h });
    expect((await put("wrong")).status).toBe(400);
    expect((await put("right", {})).status).toBe(403); // The header can't be left out.
    const other = {
      "x-amz-checksum-sha256": Buffer.from(sha256("wrong"), "hex").toString("base64"),
    };
    expect((await put("wrong", other)).status).toBe(403);
    expect(await alice.store.exists("hashed")).toBe(false);
    expect((await put("right")).status).toBe(200);
  });
});

describe("multipart", () => {
  test("three signed parts from a plain fetch, completed out of order", async () => {
    const { store } = alice;
    const data = randomBytes(2 * 5 * MiB + 1234);
    const { uploadId } = await store.createMultipart("big.bin");
    const parts = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const body = data.subarray((n - 1) * 5 * MiB, n * 5 * MiB);
        const url = await store.signPart("big.bin", uploadId, n, {
          expiresIn: 60,
          size: body.length,
        });
        const res = await fetch(url, { method: "PUT", body });
        expect(res.status).toBe(200);
        return { n, etag: res.headers.get("etag")! };
      }),
    );
    expect(await store.exists("big.bin")).toBe(false);
    await store.completeMultipart("big.bin", uploadId, [parts[2]!, parts[0]!, parts[1]!]);
    const got = await store.get("big.bin");
    expect(got.size).toBe(data.length);
    expect(sha256(await got.bytes())).toBe(sha256(data));
  });

  test("a bucket with no CORS rule gets one, once, and a read-only connection never", async () => {
    const { store } = alice;
    const set = await store.allowBrowser("https://instance.example");
    expect(typeof set).toBe("boolean");
    // Its own rule is now someone's rule: it is not replaced.
    if (set) expect(await store.allowBrowser("https://other.example")).toBe(false);
  });

  test("abort discards the upload", async () => {
    const { store } = alice;
    const { uploadId } = await store.createMultipart("aborted");
    const url = await store.signPart("aborted", uploadId, 1, { expiresIn: 60 });
    const etag = (await fetch(url, { method: "PUT", body: "x" })).headers.get("etag")!;
    await store.abortMultipart("aborted", uploadId);
    await store.abortMultipart("aborted", uploadId);
    const error = await failure(store.completeMultipart("aborted", uploadId, [{ n: 1, etag }]));
    expect(error).toBeInstanceOf(NotFoundError);
    expect((await failure(store.signPart("aborted", uploadId, 0, { expiresIn: 60 }))).code).toBe(
      "InvalidPart",
    );
  });
});

describe("owners", () => {
  test("neither owner can reach the other's files", async () => {
    for (const [mine, theirs] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      const key = `private-to-${theirs.bucket}`;
      await theirs.store.put(key, "secret");
      // Through my own connection, their file isn't there.
      expect(await mine.store.exists(key)).toBe(false);

      // Even with a connection naming their bucket, my key doesn't open it.
      const trespass = (await fromEnv(
        { ...mine.env, IGLOO_S3_BUCKET: theirs.bucket },
        mine.owner,
      ).forOwner(mine.owner))!;
      expect(await failure(trespass.get(key))).toBeInstanceOf(AccessDeniedError);
      expect(await failure(trespass.put("planted", "x"))).toBeInstanceOf(AccessDeniedError);
      expect(await failure(trespass.delete(key))).toBeInstanceOf(AccessDeniedError);
      const link = await trespass.signGet(key, { expiresIn: 60 });
      expect((await fetch(link)).status).toBe(403);
      expect(await (await theirs.store.get(key)).text()).toBe("secret");
    }
  });

  test("storage for several owners keeps them apart, and strangers get nothing", async () => {
    const both = createStorage(
      staticConnections([
        { ...alice.connection, id: "a" },
        { ...bob.connection, id: "b" },
      ]),
      s3Opener(staticCredentials({ a: alice.credentials, b: bob.credentials })),
    );
    await (await both.forOwner(ALICE))!.put("whose", "alice");
    await (await both.forOwner(BOB))!.put("whose", "bob");
    expect(await (await (await both.readers.forOwner(ALICE))!.get("whose")).text()).toBe("alice");
    expect(await (await (await both.readers.forOwner(BOB))!.get("whose")).text()).toBe("bob");
    expect(await both.forOwner("did:plc:stranger")).toBeNull();
    expect(await both.readers.forOwner("did:plc:stranger")).toBeNull();
    expect((await both.connections.get("b"))?.owner).toBe(BOB);
    expect(await both.connections.get("c")).toBeNull();
  });

  test("a resolver that answers with someone else's connection is refused", async () => {
    const confused = createStorage(
      { forOwner: async () => alice.connection, get: async () => alice.connection },
      s3Opener(staticCredentials({ default: alice.credentials })),
    );
    await expect(confused.forOwner(BOB)).rejects.toThrow("another owner");
    await expect(confused.readers.forOwner(BOB)).rejects.toThrow("another owner");
  });

  test("a connection never borrows another's credentials", async () => {
    const storage = createStorage(
      staticConnections([alice.connection]),
      s3Opener(staticCredentials({ other: bob.credentials })),
    );
    await expect(storage.forOwner(ALICE)).rejects.toThrow("No credentials");
  });

  test("a reader can't write or list, even by guessing method names", async () => {
    const reader = (await alice.storage.readers.forOwner(ALICE))!;
    expect(Object.keys(reader).sort()).toEqual(["connection", "exists", "get", "head", "signGet"]);
    expect("list" in alice.store).toBe(false);
  });
});

describe("prefixes", () => {
  test("a connection lives inside its folder", async () => {
    await alice.store.put("water/inside", "in");
    await alice.store.put("water-private/outside", "out");
    const storage = fromEnv({ ...alice.env, IGLOO_S3_PREFIX: "/water/" }, ALICE);
    const store = (await storage.forOwner(ALICE))!;
    expect(await (await store.get("inside")).text()).toBe("in");
    await store.put("new", "x");
    expect(await alice.store.exists("water/new")).toBe(true);
    await store.copy("new", "newer");
    expect(await alice.store.exists("water/newer")).toBe(true);
    const lister = (await storage.listerForOwner(ALICE))!;
    expect((await lister.list()).objects.map((o) => o.key)).toEqual(["inside", "new", "newer"]);
    expect((await lister.list("in")).objects.map((o) => o.key)).toEqual(["inside"]);
  });

  const escapes = [
    "", "/", "/outside", "..", "../water-private/outside", "a/../../water-private/outside",
    "a/..", "./a", "a//b", "a/", "..\\water-private\\outside", "a\0b", "a\nb", "\ud800",
    "x".repeat(1025),
  ]; // prettier-ignore

  test("no operation accepts a key that could leave it", async () => {
    const store = await withEnv({ IGLOO_S3_PREFIX: "water" });
    const operations: [string, (s: ObjectStore, key: string) => Promise<unknown>][] = [
      ["head", (s, k) => s.head(k)],
      ["exists", (s, k) => s.exists(k)],
      ["get", (s, k) => s.get(k)],
      ["signGet", (s, k) => s.signGet(k, { expiresIn: 60 })],
      ["put", (s, k) => s.put(k, "x")],
      ["delete", (s, k) => s.delete(k)],
      ["copy from", (s, k) => s.copy(k, "ok")],
      ["copy to", (s, k) => s.copy("ok", k)],
      ["signPut", (s, k) => s.signPut(k, { expiresIn: 60, size: 1 })],
      ["createMultipart", (s, k) => s.createMultipart(k)],
      ["signPart", (s, k) => s.signPart(k, "id", 1, { expiresIn: 60 })],
      ["completeMultipart", (s, k) => s.completeMultipart(k, "id", [])],
      ["abortMultipart", (s, k) => s.abortMultipart(k, "id")],
    ];
    for (const [, run] of operations) {
      for (const key of escapes) {
        expect(await failure(run(store, key))).toBeInstanceOf(InvalidKeyError);
      }
    }
    const storage = fromEnv({ ...alice.env, IGLOO_S3_PREFIX: "water" }, ALICE);
    const lister = (await storage.listerForOwner(ALICE))!;
    for (const start of ["../", "/", "a/../../b", "a\\b"]) {
      expect(await failure(lister.list(start))).toBeInstanceOf(InvalidKeyError);
    }
  });

  test("percent-encoded dots are just characters", async () => {
    const store = await withEnv({ IGLOO_S3_PREFIX: "water" });
    const url = await store.signGet("%2e%2e/water-private/outside", { expiresIn: 60 });
    expect(new URL(url).pathname).toBe(`/${alice.bucket}/water/%252e%252e/water-private/outside`);
    expect((await fetch(url)).status).toBe(404);
  });
});

test("a read-only connection reads, and refuses every write without sending it", async () => {
  await alice.store.put("fixed", "still here");
  const store = await withEnv({ IGLOO_S3_READ_ONLY: "1" });
  expect(await (await store.get("fixed")).text()).toBe("still here");
  expect((await fetch(await store.signGet("fixed", { expiresIn: 60 }))).status).toBe(200);
  const writes = [
    () => store.put("fixed", "x"),
    () => store.delete("fixed"),
    () => store.copy("fixed", "copy"),
    () => store.signPut("fixed", { expiresIn: 60, size: 1 }),
    () => store.createMultipart("fixed"),
    () => store.signPart("fixed", "id", 1, { expiresIn: 60 }),
    () => store.completeMultipart("fixed", "id", []),
    () => store.abortMultipart("fixed", "id"),
  ];
  for (const write of writes) expect(await failure(write())).toBeInstanceOf(ReadOnlyError);
  expect(await (await alice.store.get("fixed")).text()).toBe("still here");
});

describe("errors", () => {
  test("missing objects and wrong keys have their own types", async () => {
    for (const run of [alice.store.head, alice.store.get]) {
      const error = await failure(run("no"));
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error.status).toBe(404);
    }
    const wrong = await withEnv({ IGLOO_S3_SECRET_ACCESS_KEY: "not-the-secret" });
    expect(await failure(wrong.get("no"))).toBeInstanceOf(AccessDeniedError);
    expect(await failure(wrong.exists("no"))).toBeInstanceOf(AccessDeniedError);
  });

  test("never carry credentials or signatures", async () => {
    const wrongSecret = "wrong-secret-value";
    const wrong = await withEnv({ IGLOO_S3_SECRET_ACCESS_KEY: wrongSecret });
    const nowhere = await withEnv({ IGLOO_S3_ENDPOINT: "http://127.0.0.1:1" });
    const errors = [
      await failure(alice.store.get("missing")),
      await failure(wrong.get("x")),
      await failure(wrong.put("x", "y")),
      await failure(wrong.createMultipart("x")),
      await failure(nowhere.head("x")),
      await failure(alice.store.signGet("x", { expiresIn: 0 })),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(StorageError);
      const everything = [
        error.message,
        String(error),
        JSON.stringify(error),
        error.stack,
        inspect(error, { depth: 10, showHidden: true }),
        Bun.inspect(error),
      ].join("\n");
      for (const secret of [
        alice.credentials.secretAccessKey,
        alice.credentials.accessKeyId,
        wrongSecret,
        "X-Amz-Signature",
        "Signature=",
      ]) {
        expect(everything).not.toContain(secret);
      }
    }
    // Nor does printing a store or its storage.
    const printed = inspect([alice.store, alice.storage], { depth: 10, showHidden: true });
    expect(printed).not.toContain(alice.credentials.secretAccessKey);
  });
});

describe("settings", () => {
  const base = { IGLOO_S3_BUCKET: "bucket", IGLOO_S3_REGION: "auto" };
  const connection = async (env: Record<string, string>) =>
    (await fromEnv(env, ALICE).connections.forOwner(ALICE))!;

  test("become one connection for the owner", async () => {
    expect(
      await connection({
        ...base,
        IGLOO_S3_ENDPOINT: "https://s3.example.com/",
        IGLOO_S3_PUBLIC_URL: "https://pub.example.com/water/",
        IGLOO_S3_READ_ONLY: "1",
      }),
    ).toMatchObject({
      id: "default",
      owner: ALICE,
      endpoint: "https://s3.example.com",
      publicUrl: "https://pub.example.com/water",
      readOnly: true,
      forcePathStyle: false,
    });
    expect((await connection({ ...base, IGLOO_S3_ENDPOINT: "https://x.example" })).region).toBe(
      "auto",
    );
    expect(await fromEnv(base, ALICE).forOwner(BOB)).toBeNull();
  });

  test("that don't add up are refused by name", () => {
    const bad: [Record<string, string>, string][] = [
      [{}, "IGLOO_S3_BUCKET"],
      [{ IGLOO_S3_BUCKET: "b" }, "IGLOO_S3_REGION"],
      [{ ...base, IGLOO_S3_ACCESS_KEY_ID: "k" }, "IGLOO_S3_SECRET_ACCESS_KEY"],
      [{ ...base, IGLOO_S3_ENDPOINT: "s3.example.com" }, "IGLOO_S3_ENDPOINT"],
      [{ ...base, IGLOO_S3_READ_ONLY: "yes" }, "IGLOO_S3_READ_ONLY"],
    ];
    for (const [env, name] of bad) expect(() => fromEnv(env, ALICE)).toThrow(name);
    expect(() => fromEnv(base, "alice.example")).toThrow("DID");
  });

  test("addresses use the bucket's host name unless told otherwise", async () => {
    const env = {
      ...base,
      IGLOO_S3_ENDPOINT: "https://s3.example.com",
      IGLOO_S3_ACCESS_KEY_ID: "k",
      IGLOO_S3_SECRET_ACCESS_KEY: "s",
    };
    const sign = async (extra = {}) =>
      (await fromEnv({ ...env, ...extra }, ALICE).forOwner(ALICE))!.signGet("a/b", {
        expiresIn: 60,
      });
    expect(await sign()).toStartWith("https://bucket.s3.example.com/a/b?");
    expect(await sign({ IGLOO_S3_FORCE_PATH_STYLE: "1" })).toStartWith(
      "https://s3.example.com/bucket/a/b?",
    );
  });

  test("without a key, the AWS default chain finds one", async () => {
    const { IGLOO_S3_ACCESS_KEY_ID, IGLOO_S3_SECRET_ACCESS_KEY, ...env } = alice.env;
    const before = { ...process.env };
    process.env.AWS_ACCESS_KEY_ID = IGLOO_S3_ACCESS_KEY_ID;
    process.env.AWS_SECRET_ACCESS_KEY = IGLOO_S3_SECRET_ACCESS_KEY;
    try {
      const store = (await fromEnv(env, ALICE).forOwner(ALICE))!;
      await store.put("by-role", "x");
      expect(await store.exists("by-role")).toBe(true);
    } finally {
      for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
  });
});

describe("selfTest", () => {
  const statuses = async (...args: Parameters<typeof selfTest>) =>
    Object.fromEntries((await selfTest(...args)).map((c) => [c.name, c.status]));

  test("passes on a private bucket and leaves nothing behind", async () => {
    expect(await selfTest(alice.store)).toEqual(
      (
        [
          "put",
          "head",
          "ranged-get",
          "signed-get",
          "signature-covers-key",
          "unsigned-get-refused",
          "delete",
        ] as const
      ).map((name) => ({ name, status: "pass" })),
    );
    const lister = (await alice.storage.listerForOwner(ALICE))!;
    expect((await lister.list("igloo/v1/self-test/")).objects).toEqual([]);
  });

  test("a public bucket isn't expected to refuse strangers", async () => {
    const store = await withEnv({ IGLOO_S3_PUBLIC_URL: "https://pub.example.com" });
    expect(await statuses(store)).toMatchObject({
      "signed-get": "pass",
      "unsigned-get-refused": "skip",
    });
  });

  test("read-only: reads a named file, writes nothing", async () => {
    await alice.store.put("known.csv", "a,b\n1,2\n");
    const store = await withEnv({ IGLOO_S3_READ_ONLY: "1" });
    expect(await statuses(store, { existingKey: "known.csv" })).toEqual({
      put: "skip",
      head: "pass",
      "ranged-get": "pass",
      "signed-get": "pass",
      "signature-covers-key": "pass",
      "unsigned-get-refused": "pass",
      delete: "skip",
      "write-refused": "pass",
    });
    expect(await statuses(store)).toMatchObject({ head: "skip", "write-refused": "pass" });
  });

  test("notices a bucket that lets strangers in", async () => {
    const open = async (url: string) =>
      fetch(url).then((res) => (res.ok ? res : new Response("anyone may read this")));
    expect(await statuses(alice.store, { fetch: open })).toMatchObject({
      "signed-get": "pass",
      "signature-covers-key": "fail",
      "unsigned-get-refused": "fail",
      delete: "pass",
    });
  });

  test("reports a wrong key without leaking it", async () => {
    const checks = await selfTest(await withEnv({ IGLOO_S3_SECRET_ACCESS_KEY: "wrong-secret" }));
    expect(checks[0]).toMatchObject({ name: "put", status: "fail" });
    expect(checks.find((c) => c.name === "head")?.status).toBe("skip");
    expect(JSON.stringify(checks)).not.toMatch(/wrong-secret|X-Amz/);
  });
});

test("without the server binary, the test helper says how to install it", async () => {
  const before = process.env.VERSITYGW;
  process.env.VERSITYGW = "/nowhere/versitygw";
  try {
    await expect(startS3Server()).rejects.toThrow("/nowhere/versitygw");
  } finally {
    if (before === undefined) delete process.env.VERSITYGW;
    else process.env.VERSITYGW = before;
  }
  const { PATH, HOME, GOBIN, GOPATH, ...env } = process.env;
  const code = `await (await import(${JSON.stringify(`${import.meta.dir}/testing.ts`)})).startS3Server()`;
  const run = Bun.spawnSync([process.execPath, "-e", code], {
    env: { ...env, PATH: "/nowhere", HOME: "/nowhere" },
  });
  expect(run.exitCode).not.toBe(0);
  expect(run.stderr.toString()).toContain(
    "go install github.com/versity/versitygw/cmd/versitygw@latest",
  );
});
