/** Connecting buckets, making datasets of what is in them, and starting and restarting. */
import type { Bucket, CheckResult, Dataset, DatasetDetail, Suggestions } from "@igloo/api";
import { startS3Server, type TestBucket, type TestS3Server } from "@igloo/storage/testing";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { suggest } from "../src/counting.ts";
import { sampleFiles } from "./sample.ts";
import {
  addDataset,
  Caller,
  connect,
  PASSWORD,
  refusal,
  signIn,
  startInstance,
  tokenFor,
  type TestInstance,
} from "./support.ts";

let s3: TestS3Server;
let bucket: TestBucket;
let inst: TestInstance;
let owner: Caller;
/** Everything said in the log, by every instance here. */
const said: string[] = [];
const spies = (["log", "warn", "error"] as const).map((level) =>
  spyOn(console, level).mockImplementation((...args) => void said.push(args.join(" "))),
);

beforeAll(async () => {
  s3 = await startS3Server();
  bucket = await s3.createBucket();
  await bucket.put(sampleFiles());
  inst = await startInstance();
  owner = await signIn(inst.url);
});
afterAll(async () => {
  await inst?.remove();
  await s3?.stop();
  for (const spy of spies) spy.mockRestore();
});
const until = async <T>(ask: () => Promise<T | undefined | false>): Promise<T> => {
  for (let i = 0; i < 200; i++) {
    const answer = await ask();
    if (answer) return answer;
    await Bun.sleep(20);
  }
  throw new Error("It never happened");
};

describe("a fresh instance", () => {
  test("needs no settings, and prints where to go and the code to set it up with", async () => {
    said.length = 0;
    let fresh = await startInstance({ IGLOO_PASSWORD: undefined });
    const log = said.join("\n");
    expect(log).toMatch(/Open http:\/\/localhost:\d+/);
    const code = /setup code: (\S+)/.exec(log)![1]!;
    const visitor = new Caller(fresh.url);
    const setup = (code: string, password = "maya's own password") =>
      visitor.api("POST", "/auth/setup", { code, password });
    expect(await visitor.get<object>("/auth")).toEqual({
      setup: true,
      signedIn: false,
      passwordFrom: null,
    });
    expect(await refusal(visitor.api("POST", "/auth/login", { password: "" }))).toBe(
      "401 WrongPassword",
    );
    expect(await refusal(setup("nope"))).toBe("401 WrongCode");
    expect(await refusal(setup(code, "short"))).toBe("400 InvalidRequest");
    const answers = await Promise.all([setup(code), setup(code)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(await refusal(setup(code))).toBe("409 AlreadySetUp");
    const maya = await signIn(fresh.url, "maya's own password");
    expect(await maya.get<object>("/auth")).toEqual({
      setup: false,
      signedIn: true,
      passwordFrom: "stored",
    });

    // A new password ends every other session.
    const elsewhere = await signIn(fresh.url, "maya's own password");
    const change = (current: string) =>
      maya.api("POST", "/auth/password", { current, password: "a better password" });
    expect(await refusal(change("wrong"))).toBe("401 WrongPassword");
    expect(await refusal(change("maya's own password"))).toBe("200");
    expect((await maya.get("/")).you.kind).toBe("owner");
    expect((await elsewhere.get("/")).you.kind).toBe("anyone");

    // Set from outside, it wins, and ends the sessions of the one before.
    const { cookie } = maya;
    fresh = await fresh.restart({ IGLOO_PASSWORD: PASSWORD });
    const again = new Caller(fresh.url);
    again.cookie = cookie;
    expect(await again.get<object>("/auth")).toEqual({
      setup: false,
      signedIn: false,
      passwordFrom: "env",
    });
    const now = await signIn(fresh.url);
    expect(
      await refusal(
        now.api("POST", "/auth/password", { current: PASSWORD, password: "x".repeat(10) }),
      ),
    ).toBe("409 SetByEnvironment");
    expect(await refusal(now.api("POST", "/auth/setup", { code, password: "x".repeat(10) }))).toBe(
      "409 SetByEnvironment",
    );
    await fresh.remove();
  });

  test("wrong passwords are limited per address, right ones aren't counted", async () => {
    const fresh = await startInstance({ IGLOO_CLIENT_IP_HEADER: "x-real-ip" });
    const visitor = new Caller(fresh.url);
    const from = (ip: string, password: string) =>
      visitor.api("POST", "/auth/login", { password }, { "x-real-ip": ip });
    for (let i = 0; i < 12; i++) expect((await from("5.5.5.5", PASSWORD)).status).toBe(200);
    visitor.cookie = "";
    // All at once, so none slips by while another is checked.
    const tries = await Promise.all(Array.from({ length: 15 }, () => from("1.2.3.4", "wrong")));
    expect(tries.filter((t) => t.status === 401)).toHaveLength(10);
    const refused = await from("1.2.3.4", PASSWORD);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(500);
    expect((await from("5.6.7.8", PASSWORD)).status).toBe(200);
    await fresh.remove();
  });
});

describe("buckets", () => {
  const typed = () => ({
    provider: "other",
    endpoint: `${bucket.connection.endpoint}/${bucket.bucket}/`,
    accessKeyId: bucket.connection.accessKeyId,
    secretAccessKey: bucket.connection.secretAccessKey,
  });

  test("are checked before they are saved, and nothing is written to them", async () => {
    const before = await bucket.contents();
    const check = await owner.post<CheckResult>("/buckets/check", typed());
    expect(check.ok).toBe(true);
    expect(check.use.bucket).toBe(bucket.bucket);
    expect((await owner.get("/buckets")).buckets).toEqual([]);

    const wrong = await owner.api("POST", "/buckets", {
      ...typed(),
      name: "main",
      bucket: bucket.bucket,
      secretAccessKey: "wrong-secret-value",
    });
    expect(wrong).toMatchObject({
      status: 422,
      body: { error: "CheckFailed", hint: expect.any(String), check: { ok: false } },
    });

    const saved = await connect(owner, bucket);
    expect(saved).toMatchObject({
      name: "main",
      access: "read",
      delivery: "stream",
      managed: false,
      datasets: 0,
      lastCheck: { ok: true },
    });
    expect(bucket.connection.accessKeyId).toStartWith(saved.keyHint);
    expect(saved.keyHint.length).toBeLessThanOrEqual(6);
    expect(
      await refusal(
        owner.api("POST", "/buckets", { ...typed(), name: "main", bucket: bucket.bucket }),
      ),
    ).toBe("409 NameTaken");
    expect(
      await refusal(
        owner.api("POST", "/buckets", { ...typed(), name: "default", bucket: bucket.bucket }),
      ),
    ).toBe("409 NameTaken");
    expect(await bucket.contents()).toEqual(before);
    expect(JSON.stringify(await owner.get("/buckets"))).not.toContain(
      bucket.connection.accessKeyId,
    );
  });

  test("can be browsed", async () => {
    const top = await owner.get("/buckets/main/objects");
    expect(top.folders).toEqual(["Field Notes/", "flows/", "photos/", "rainfall/"]);
    expect(top.files.map((f: { key: string }) => f.key)).toEqual(["notes.txt"]);
    const flows = await owner.get("/buckets/main/objects?folder=flows/");
    expect(flows.folders).toEqual(["flows/2026/"]);
    expect(flows.files.map((f: { key: string }) => f.key)).toEqual([
      "flows/README.md",
      "flows/gauges.csv",
    ]);
    expect(await refusal(owner.api("GET", "/buckets/main/objects?folder=flows"))).toBe(
      "400 InvalidRequest",
    );
    expect(await refusal(owner.api("GET", "/buckets/nosuch/objects"))).toBe("404 NotFound");
  });

  test("suggest their folders of data", async () => {
    await addDataset(owner, { slug: "rainfall", prefix: "photos/" });
    await addDataset(owner, { slug: "river", prefix: "flows/" });
    const { suggestions, partial } = await owner.get<Suggestions>("/buckets/main/suggestions");
    expect(partial).toBe(false);
    expect(
      suggestions.map(({ prefix, slug, files, formats, dataset }) => [
        prefix,
        slug,
        files,
        formats,
        dataset,
      ]),
    ).toEqual([
      ["Field Notes/", "field-notes", 2, ["jsonl"], undefined],
      ["flows/", "river", 4, ["parquet", "csv"], "river"],
      ["rainfall/", "rainfall-2", 2, ["csv"], undefined],
    ]);
    for (const slug of ["rainfall", "river"]) await owner.api("DELETE", `/datasets/${slug}`);
  });

  test("renaming keeps datasets, and forgetting one asks first and deletes no file", async () => {
    const before = await bucket.contents();
    await addDataset(owner, { slug: "flows", prefix: "flows/" });
    const renamed = await owner.api<Bucket>("PATCH", "/buckets/main", {
      name: "rivers",
      delivery: "redirect",
    });
    expect(renamed.body).toMatchObject({ name: "rivers", delivery: "redirect", datasets: 1 });
    expect((await owner.get<Dataset>("/datasets/flows")).source!.bucket).toBe("rivers");
    expect(await refusal(owner.api("DELETE", "/buckets/rivers"))).toBe("409 InUse");
    expect((await owner.api("DELETE", "/buckets/rivers?datasets=forget")).status).toBe(204);
    expect((await owner.get("/datasets")).datasets).toEqual([]);
    expect(await bucket.contents()).toEqual(before);
  });
});

describe("datasets", () => {
  beforeAll(async () => void (await connect(owner, bucket)));

  test("start private, counted, with the folder's README", async () => {
    const flows = await addDataset(owner, { slug: "flows", prefix: "flows/" });
    expect(flows).toMatchObject({
      public: false,
      tags: [],
      writable: false,
      stats: { files: 4, formats: ["parquet", "csv"], partial: false },
    });
    expect(flows.problem).toBeUndefined();
    const detail = await owner.get<DatasetDetail>("/datasets/flows");
    expect(detail).toMatchObject({
      readmeFrom: "bucket",
      readme: expect.stringContaining("# River flows"),
    });
    expect(
      await refusal(owner.api("POST", "/datasets", { slug: "flows", bucket: "main", prefix: "" })),
    ).toBe("409 NameTaken");
    for (const bad of [
      { slug: "admin", prefix: "" },
      { slug: "x", prefix: "../flows/" },
      { slug: "x", prefix: "/flows/" },
      { slug: "x", prefix: "flows" },
      { slug: "x", prefix: "", bucket: "nosuch" },
    ]) {
      expect(await refusal(owner.api("POST", "/datasets", { bucket: "main", ...bad }))).toBe(
        "400 InvalidRequest",
      );
    }
  });

  test("can be described, renamed, searched and cleared", async () => {
    const change = (body: object, slug = "flows") => owner.api("PATCH", `/datasets/${slug}`, body);
    await change({
      title: "River flows",
      tags: ["water", "water", "usgs"],
      readme: "Mine.",
      license: "CC0-1.0",
    });
    expect(await owner.get<object>("/datasets/flows")).toMatchObject({
      title: "River flows",
      tags: ["water", "usgs"],
      readme: "Mine.",
      readmeFrom: "igloo",
    });
    expect((await owner.get("/datasets?q=RIVER+usgs")).datasets).toHaveLength(1);
    expect((await owner.get("/datasets?q=river+snow")).datasets).toHaveLength(0);
    await addDataset(owner, { slug: "rain", prefix: "rainfall/" });
    expect(await refusal(change({ slug: "rain" }))).toBe("409 NameTaken");
    expect(
      (await change({ slug: "rivers", title: null, readme: null })).body.title,
    ).toBeUndefined();
    expect(await refusal(owner.api("GET", "/datasets/flows"))).toBe("404 NotFound");
    expect((await owner.get("/datasets/rivers")).readmeFrom).toBe("bucket");
    await change({ slug: "flows" }, "rivers");
  });

  test("files are listed whole, by the page, and by folder", async () => {
    const all = await owner.get("/datasets/flows/files");
    expect(all.folders).toBeUndefined();
    expect(all.files.map((f: { path: string }) => f.path)).toEqual([
      "2026/april.parquet",
      "2026/may.parquet",
      "README.md",
      "gauges.csv",
    ]);
    const first = await owner.get("/datasets/flows/files?limit=3");
    const rest = await owner.get(
      `/datasets/flows/files?limit=3&cursor=${encodeURIComponent(first.cursor)}`,
    );
    expect([...first.files, ...rest.files]).toEqual(all.files);
    expect(rest.cursor).toBeUndefined();
    const top = await owner.get("/datasets/flows/files?folder=");
    expect([top.folders, top.files.length]).toEqual([["2026/"], 2]);
    expect((await owner.get("/datasets/flows/files?folder=2026/")).files[0].path).toBe(
      "2026/april.parquet",
    );
    expect(await refusal(owner.api("GET", "/datasets/flows/files?limit=1001"))).toBe(
      "400 InvalidRequest",
    );
  });

  test("files are previewed from the bucket", async () => {
    const may = await owner.get("/datasets/flows/preview?path=2026/may.parquet&rows=3");
    expect([may.rowCount, may.rows.length, may.format]).toEqual([600, 3, "parquet"]);
    const old = await owner.get("/datasets/rain/preview?path=2025.csv.gz");
    expect(old.columns).toEqual([
      { name: "day", type: "DATE" },
      { name: "mm", type: "BIGINT" },
    ]);
    expect(await refusal(owner.api("GET", "/datasets/flows/preview?path=README.md"))).toBe(
      "422 NotATable",
    );
    expect(await refusal(owner.api("GET", "/datasets/flows/preview?path=no.csv"))).toBe(
      "404 NotFound",
    );
    expect(
      await refusal(owner.api("GET", "/datasets/flows/preview?path=gauges.csv&rows=201")),
    ).toBe("400 InvalidRequest");
  });

  test("when the bucket stops working, the owner learns why and strangers don't", async () => {
    await owner.api("PATCH", "/datasets/flows", { public: true });
    // Behind Igloo's back: the key it has saved is no longer the bucket's.
    const { db } = inst.instance;
    const sealed = await db
      .prepare("SELECT sealed_key FROM buckets WHERE name = 'main'")
      .first<string>("sealed_key");
    const other = await s3.createBucket();
    await connect(owner, other, { name: "other" });
    await db
      .prepare(
        "UPDATE buckets SET sealed_key = (SELECT sealed_key FROM buckets WHERE name = 'other') WHERE name = 'main'",
      )
      .run();

    const broken = await owner.post<Dataset>("/datasets/flows/refresh");
    expect(broken.problem).toMatchObject({ code: "NoListPermission", hint: expect.any(String) });
    expect(broken.stats!.files).toBe(4);
    const stranger = new Caller(inst.url);
    expect((await stranger.get<Dataset>("/datasets/flows")).problem).toBeUndefined();
    const refused = await stranger.api("GET", "/datasets/flows/files");
    expect(refused).toMatchObject({ status: 502, body: { error: "StorageFailed" } });
    expect(JSON.stringify(refused.body)).not.toContain(bucket.bucket);
    expect((await owner.api("GET", "/datasets/flows/files")).body.message).toContain(bucket.bucket);
    expect((await owner.post<CheckResult>("/buckets/main/check")).ok).toBe(false);
    expect((await owner.get("/buckets")).buckets[0].lastCheck).toMatchObject({
      ok: false,
      problem: {},
    });

    // New keys are checked, saved, and the counting catches up by itself.
    const { accessKeyId, secretAccessKey } = bucket.connection;
    expect(await refusal(owner.api("PATCH", "/buckets/main", { accessKeyId }))).toBe(
      "400 InvalidRequest",
    );
    const bad = { accessKeyId, secretAccessKey: "wrong-secret-value" };
    expect(await refusal(owner.api("PATCH", "/buckets/main", bad))).toBe("422 CheckFailed");
    expect(
      await refusal(owner.api("PATCH", "/buckets/main", { accessKeyId, secretAccessKey })),
    ).toBe("200");
    await until(async () => (await owner.get<Dataset>("/datasets/flows")).problem === undefined);
    expect(sealed).not.toContain(secretAccessKey);
  });
});

describe("uploads", () => {
  let writable: TestBucket;
  beforeAll(async () => {
    writable = await s3.createBucket();
    await writable.put({ "in/there.csv": "a\n" });
    await connect(owner, writable, { name: "writable", access: "write" });
    await addDataset(owner, { slug: "inbox", bucket: "writable", prefix: "in/" });
  });
  const ask = (files: object[], more = {}, slug = "inbox") =>
    owner.api("POST", `/datasets/${slug}/uploads`, { files, ...more });

  test("need a writable bucket, and connecting one leaves nothing in it", async () => {
    expect(await refusal(ask([{ path: "x.csv", size: 1 }], {}, "flows"))).toBe("409 ReadOnly");
    expect((await writable.contents()).map((line) => line.split(" ")[0])).toEqual(["in/there.csv"]);
    expect((await owner.get<Dataset>("/datasets/inbox")).writable).toBe(true);
  });

  test("go straight to the bucket", async () => {
    const { body } = await ask([{ path: "2026/new.csv", size: 4 }]);
    const put = await fetch(body.uploads[0].url, { method: "PUT", body: "a\n1\n" });
    expect(put.status).toBe(200);
    expect(new URL(body.uploads[0].url).origin).toBe(s3.endpoint);
    expect((await owner.post<Dataset>("/datasets/inbox/refresh")).stats!.files).toBe(2);
    expect(await (await owner.fetch("/inbox/2026/new.csv")).text()).toBe("a\n1\n");
  });

  test("replace a file only when asked, and stay inside the dataset", async () => {
    const taken = await ask([
      { path: "there.csv", size: 1 },
      { path: "new.csv", size: 1 },
    ]);
    expect(taken).toMatchObject({
      status: 409,
      body: { error: "FileExists", message: "Already there: there.csv." },
    });
    expect((await ask([{ path: "there.csv", size: 1 }], { overwrite: true })).status).toBe(200);
    for (const path of ["../out.csv", "/x", "a//b", ".DS_Store", "x/"]) {
      expect(await refusal(ask([{ path, size: 1 }]))).toBe("400 InvalidRequest");
    }
    expect(
      await refusal(
        ask([
          { path: "a", size: 1 },
          { path: "a", size: 1 },
        ]),
      ),
    ).toBe("400 InvalidRequest");
    expect(await refusal(ask([{ path: "a", size: 2 ** 50 }]))).toBe("200");
    expect(
      await refusal(
        ask([
          { path: "a", size: 2 ** 50 },
          { path: "b", size: 2 ** 50 },
        ]),
      ),
    ).toBe("413 TooLarge");
  });

  test("large files come in parts", async () => {
    const size = 64 * 1024 * 1024 + 10;
    const { body } = await ask([{ path: "big.bin", size }]);
    const { id, partSize, parts } = body.uploads[0].multipart;
    expect([partSize, parts.length]).toEqual([64 * 1024 * 1024, 2]);
    const data = new Uint8Array(size).fill(7);
    const etags = [];
    for (const { n, url } of parts) {
      const res = await fetch(url, {
        method: "PUT",
        body: data.subarray((n - 1) * partSize, n * partSize),
      });
      etags.push({ n, etag: res.headers.get("etag") });
    }
    const finish = (list: object[]) =>
      owner.api("POST", "/datasets/inbox/uploads/complete", { path: "big.bin", id, parts: list });
    expect(await refusal(finish([{ n: 1, etag: '"00000000000000000000000000000000"' }]))).toBe(
      "400 InvalidRequest",
    );
    expect((await finish(etags)).status).toBe(204);
    const head = await owner.fetch("/inbox/big.bin", { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(String(size));
  });

  test("a bucket goes back to read-only", async () => {
    await owner.api("PATCH", "/buckets/writable", { access: "read" });
    expect(await refusal(ask([{ path: "x.csv", size: 1 }]))).toBe("409 ReadOnly");
  });
});

describe("the bucket from the environment", () => {
  test("is there from the start, can't be changed here, and outlives a restart", async () => {
    let env = await startInstance({ ...bucket.env, IGLOO_S3_REGION: "eu-west-1" });
    let maya = await signIn(env.url);
    const settled = await until(async () => {
      const [b] = (await maya.get<{ buckets: Bucket[] }>("/buckets")).buckets;
      return b?.lastCheck && b;
    });
    expect(settled).toMatchObject({
      name: "default",
      managed: true,
      access: "read",
      region: "us-east-1",
      delivery: "stream",
    });
    expect(await refusal(maya.api("PATCH", "/buckets/default", { access: "write" }))).toBe(
      "409 SetByEnvironment",
    );
    expect(await refusal(maya.api("DELETE", "/buckets/default"))).toBe("409 SetByEnvironment");
    await addDataset(maya, { slug: "flows", bucket: "default", prefix: "flows/" });
    // Added and not yet counted when the server stopped: counted on the next start.
    await env.instance.db.prepare("UPDATE datasets SET stats = NULL, counted_at = NULL").run();
    env = await env.restart();
    maya = await signIn(env.url);
    const counted = await until(async () => (await maya.get<Dataset>("/datasets/flows")).stats);
    expect(counted.files).toBe(4);

    // Without the variables the dataset is still known, and says what is missing.
    env = await env.restart(
      Object.fromEntries(Object.keys(bucket.env).map((name) => [name, undefined])),
    );
    maya = await signIn(env.url);
    expect((await maya.get("/buckets")).buckets).toEqual([]);
    expect((await maya.post<Dataset>("/datasets/flows/refresh")).problem!.hint).toContain(
      "IGLOO_S3_*",
    );
    await env.remove();
  });

  test("shows nothing to anyone after it was pointed at another place", async () => {
    let env = await startInstance(bucket.env);
    let maya = await signIn(env.url);
    await addDataset(maya, { slug: "all", bucket: "default", prefix: "", public: true });
    await maya.post("/datasets/all/shares", { days: 1 });
    // A new key or region is not another place.
    env = await env.restart({ IGLOO_S3_REGION: "eu-west-1" });
    maya = await signIn(env.url);
    expect((await maya.get<Dataset>("/datasets/all")).public).toBe(true);
    env = await env.restart({ IGLOO_S3_PREFIX: "other/" });
    maya = await signIn(env.url);
    expect((await maya.get<Dataset>("/datasets/all")).public).toBe(false);
    expect((await maya.get("/datasets/all/shares")).shares).toEqual([]);
    await env.remove();
  });

  test("one that doesn't work doesn't stop the start", async () => {
    const env = await startInstance({ ...bucket.env, IGLOO_S3_ENDPOINT: "nonsense://x y" });
    const maya = await signIn(env.url);
    const failed = await until(async () => (await maya.get("/buckets")).buckets[0]?.lastCheck);
    expect(failed).toMatchObject({ ok: false, problem: { code: "WrongEndpoint" } });
    await env.remove();
  });
});

describe("buckets from IGLOO_CONFIG", () => {
  const declare = (names: string[], more: Record<string, string> = {}) => ({
    IGLOO_CONFIG: JSON.stringify({
      buckets: Object.fromEntries(
        names.map((name) => [
          name,
          {
            endpoint: s3.endpoint,
            bucket: bucket.bucket,
            accessKeyId: "${THE_KEY_ID}",
            secretAccessKey: "${THE_SECRET}",
            ...more,
          },
        ]),
      ),
    }),
    THE_KEY_ID: bucket.connection.accessKeyId,
    THE_SECRET: bucket.connection.secretAccessKey,
  });
  const names = async (maya: Awaited<ReturnType<typeof signIn>>) =>
    (await maya.get<{ buckets: Bucket[] }>("/buckets")).buckets.map((b) => b.name);

  test("several connect at the start, beside the console's own, and leave with the file", async () => {
    let env = await startInstance({ ...declare(["one", "two"]), ...bucket.env });
    let maya = await signIn(env.url);
    await connect(maya, bucket);
    await until(async () =>
      (await maya.get<{ buckets: Bucket[] }>("/buckets")).buckets.every((b) => b.lastCheck?.ok),
    );
    expect(await names(maya)).toEqual(["default", "main", "one", "two"]);
    expect(await refusal(maya.api("PATCH", "/buckets/one", { access: "write" }))).toBe(
      "409 SetByEnvironment",
    );
    await addDataset(maya, { slug: "flows", bucket: "two", prefix: "flows/", public: true });

    env = await env.restart(declare(["one"]));
    maya = await signIn(env.url);
    expect(await names(maya)).toEqual(["default", "main", "one"]);
    expect((await maya.post<Dataset>("/datasets/flows/refresh")).problem!.hint).toContain(
      "under the same name",
    );
    // Back again, and nothing about the dataset was lost.
    env = await env.restart(declare(["one", "two"]));
    maya = await signIn(env.url);
    expect((await maya.get<Dataset>("/datasets/flows")).public).toBe(true);
    await env.remove();
  });

  test("takes over a bucket from the console, with its datasets", async () => {
    let env = await startInstance();
    let maya = await signIn(env.url);
    await connect(maya, bucket);
    await addDataset(maya, { slug: "flows", prefix: "flows/", public: true });
    env = await env.restart(declare(["main"]));
    maya = await signIn(env.url);
    expect((await maya.get<{ buckets: Bucket[] }>("/buckets")).buckets).toMatchObject([
      { name: "main", managed: true, datasets: 1 },
    ]);
    expect((await maya.get<Dataset>("/datasets/flows")).public).toBe(true);

    // The same name for another place shows nothing that nobody chose to show.
    env = await env.restart(declare(["main"], { prefix: "other" }));
    maya = await signIn(env.url);
    expect((await maya.get<Dataset>("/datasets/flows")).public).toBe(false);
    await env.remove();
  });

  test("a name that left the file and is used in the console for another place", async () => {
    let env = await startInstance(declare(["main"], { prefix: "other" }));
    let maya = await signIn(env.url);
    await addDataset(maya, { slug: "all", prefix: "", public: true });
    env = await env.restart({ IGLOO_CONFIG: undefined });
    maya = await signIn(env.url);
    await connect(maya, bucket);
    expect((await maya.get<Dataset>("/datasets/all")).public).toBe(false);
    await env.remove();
  });
});

test("with another secret, the saved keys can't be opened and Igloo says so", async () => {
  let env = await startInstance();
  let maya = await signIn(env.url);
  await connect(maya, bucket);
  await addDataset(maya, { slug: "flows", prefix: "flows/" });
  rmSync(join(env.dataDir, "secret"));
  env = await env.restart();
  maya = await signIn(env.url);
  expect((await maya.post<Dataset>("/datasets/flows/refresh")).problem!.message).toContain(
    "secret has changed",
  );
  expect(await refusal(maya.api("POST", "/buckets/main/check"))).toBe("502 StorageFailed");
  const { accessKeyId, secretAccessKey } = bucket.connection;
  expect(await refusal(maya.api("PATCH", "/buckets/main", { accessKeyId, secretAccessKey }))).toBe(
    "200",
  );
  await until(async () => (await maya.get<Dataset>("/datasets/flows")).problem === undefined);
  await env.remove();
});

describe("suggesting", () => {
  const look = async (files: string[], limits?: Parameters<typeof suggest>[4]) => {
    const b = await s3.createBucket();
    await b.put(Object.fromEntries(files.map((key) => [key, "a\n"])));
    const { suggestions, partial } = await suggest(b.store, "My Bucket", [], [], limits);
    return {
      partial,
      found: suggestions.map(
        (s) => `${s.prefix || "*"} ${s.slug} ${s.files}${s.partial ? "+" : ""}`,
      ),
    };
  };

  test("loose files are one dataset, unless there are folders beside them", async () => {
    expect((await look(["a.csv", "b.csv", "c.txt"])).found).toEqual(["* my-bucket 3"]);
    expect((await look(["Only One.csv.gz"])).found).toEqual(["Only One.csv.gz only-one 1"]);
    expect((await look(["a.csv", "x/b.csv"])).found).toEqual(["x/ x 1", "a.csv a 1"]);
    expect((await look(["x/deep/down/b.parquet", ".git/c.csv", "y/z.txt"])).found).toEqual([
      "x/ x 1",
    ]);
    expect((await look(["Admin/a.csv", "Été 2026/b.csv", "日本/c.csv"])).found).toEqual([
      "Admin/ admin-data 1",
      "Été 2026/ ete-2026 1",
      "日本/ data 1",
    ]);
    expect((await look([])).found).toEqual([]);
  });

  test("the work is bounded, and says when it stopped", async () => {
    const files = Array.from({ length: 6 }, (_, i) => `x/${i}.csv`);
    const few = { ms: 5000, folders: 500, filesPerFolder: 3, looseFiles: 10 };
    expect((await look(files, few)).found).toEqual(["x/ x 3+"]);
    const late = await look(["x/a.csv", "y/b.csv"], { ...few, ms: -1 });
    expect(late.partial).toBe(true);
  });
});

test("no key, password or token was ever logged", async () => {
  await tokenFor(owner, "read");
  const log = said.join("\n");
  for (const secret of [
    bucket.connection.secretAccessKey,
    bucket.connection.accessKeyId,
    PASSWORD,
    "igloo_",
    "igs_",
    "X-Amz-Signature",
  ]) {
    expect(log).not.toContain(secret);
  }
});
