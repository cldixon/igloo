/**
 * One owner's whole journey: the real server, a real bucket and real PDSes. The same for each way
 * to run an instance: e2e.test.ts has the container's server, worker.test.ts the Worker.
 * The tests run in order, each going on from the last.
 */
import { blobKey, instanceRkey, manifestSha256, NSID, spaceUri, versionRkey } from "@igloo/lexicon";
import {
  gateInfo,
  linksResponse,
  toolDataset,
  versionsResponse,
  whoamiResponse,
} from "@igloo/lexicon/api";
import { getDelegationToken } from "@igloo/spaces";
import { startTestNetwork, type TestAccount, type TestNetwork } from "@igloo/spaces/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { parquetWriteBuffer } from "hyparquet-writer";
import type {
  DatasetDetail,
  InstanceDetail,
  RebuildResult,
  SelfTestResult,
  Status,
  UploadInstruction,
} from "../src/shared/types.ts";
import { askGate, Browser, refusal, SETUP_CODE, Tool } from "./support.ts";

/** An instance to try everything on, and a look behind it. */
export type Stage = {
  url: string;
  bucketName: string;
  /** Straight into the bucket, as a pipeline with its own key does. */
  put(key: string, text: string): Promise<unknown>;
  exists(key: string): Promise<boolean>;
  keys(prefix?: string): Promise<string[]>;
  /** Waits for what the server does after it has answered. */
  settle(): Promise<unknown>;
  /** All the database has on disk. */
  database(): Promise<Buffer>;
  loseDatabase(): Promise<unknown>;
  stop(): Promise<unknown>;
};

export function journey(start: (network: TestNetwork) => Promise<Stage>): void {
  let network: TestNetwork;
  let server: Stage;
  let maya: Browser;
  let owner: TestAccount;
  let tool: Tool;

  const CSV = "site,flow\nA,1\nB,2\n";
  const PARQUET = new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: "site", data: ["A", "B", "C"], type: "STRING" },
        { name: "flow", data: [1.5, 2.5, 3.5], type: "DOUBLE" },
      ],
    }),
  );

  beforeAll(async () => {
    network = await startTestNetwork();
    owner = network.owner;
    server = await start(network);
    maya = new Browser(server.url);
  }, 120_000);
  afterAll(async () => {
    await server?.stop();
    await network?.stop();
  }, 30_000);

  const readRecord = async (collection: string, rkey: string) => {
    const params = new URLSearchParams({ repo: owner.did, collection, rkey });
    const res = await fetch(`${owner.pds}/xrpc/com.atproto.repo.getRecord?${params}`);
    return { status: res.status, value: ((await res.json()) as { value?: any }).value };
  };

  test("before it is claimed", async () => {
    const status = await maya.get<Status>("/status");
    expect(status).toMatchObject({ mode: "single", claimed: false, uploads: true });
    expect(status.account).toBeUndefined();
    const info = gateInfo.parse(await (await fetch(`${server.url}/igloo/v1/info`)).json());
    expect(info).toMatchObject({ igloo: 1, mode: "single", uploads: true });
    expect(info.owner).toBeUndefined();
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
    expect(await refusal(maya.get("/datasets"))).toBe("401 SignedOut");
    // Without the setup code nobody gets as far as signing in.
    expect(await refusal(maya.signIn(network.stranger))).toBe("403 WrongSetupCode");
    expect(await refusal(maya.signIn(network.stranger, "a wrong code"))).toBe("403 WrongSetupCode");
  });

  test("the owner claims it by signing in with the setup code", async () => {
    expect(await maya.signIn(owner, SETUP_CODE)).toBe("/admin");
    const status = await maya.get<Status>("/status");
    expect(status).toMatchObject({
      claimed: true,
      owner: { did: owner.did, handle: "maya.test" },
      account: { did: owner.did, uploads: true, readOnly: false, ai: false, termsNeeded: false },
    });
    // It announces itself in the owner's account.
    await server.settle();
    expect((await readRecord(NSID.instance, instanceRkey(server.url))).status).toBe(200);
  });

  test("nobody else can sign in, with the setup code or without", async () => {
    const other = new Browser(server.url);
    expect(await other.signIn(network.stranger, SETUP_CODE)).toBe("/admin?error=not_owner");
    expect(other.cookie).toBe("");
  });

  test("another site can't act with the owner's cookie", async () => {
    for (const origin of [undefined, "https://evil.example.com", "null"]) {
      const res = await fetch(`${server.url}/api/tokens`, {
        method: "POST",
        headers: { cookie: maya.cookie, ...(origin && { origin }) },
        body: "{}",
      });
      expect(res.status).toBe(403);
    }
  });

  test("the self-test passes", async () => {
    const result = await maya.post<SelfTestResult>("/instance/self-test");
    expect(result.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(result.ok).toBe(true);
    const passed = result.checks.filter((c) => c.status === "pass").map((c) => c.name);
    expect(passed).toContain("gate-refuses-strangers");
    expect(passed).toContain("browser-uploads");
    // It cleans up after itself.
    expect(await server.keys()).toEqual([]);
  });

  test("a public dataset, from the browser", async () => {
    await maya.post("/datasets", { slug: "rivers", title: "Rivers", license: "CC0-1.0" });
    const { draft } = await maya.upload("rivers", { "sites.csv": CSV, "flows.parquet": PARQUET });
    expect(draft!.files.map((f) => [f.path, f.status])).toEqual([
      ["flows.parquet", "ready"],
      ["sites.csv", "ready"],
    ]);
    expect(draft!.files[0]).toMatchObject({ format: "parquet", rows: 3 });
    expect(draft!.files[0]!.schema!.map((c) => c.name)).toEqual(["site", "flow"]);
    // The browser measures the CSV, from a link of its own.
    const csv = draft!.files[1]!;
    const { url } = await maya.get(`/datasets/rivers/draft/files/${csv.id}/link`);
    expect(await (await fetch(url)).text()).toBe(CSV);
    const schema = [
      { name: "site", type: "VARCHAR" },
      { name: "flow", type: "BIGINT" },
    ];
    await maya.call("PATCH", `/datasets/rivers/draft/files/${csv.id}`, {
      profile: { rows: 2, schema },
    });

    // Nothing is served, listed or recorded before publishing.
    const links = { owner: owner.did, dataset: "rivers", files: "*" };
    expect((await askGate(server.url, links)).status).toBe(404);
    expect((await maya.get("/public/datasets")).datasets).toEqual([]);
    expect((await readRecord(NSID.dataset, "rivers")).status).toBe(400);

    const published = await maya.post("/datasets/rivers/publish", { note: "The first" });
    expect(published).toMatchObject({ name: "maya.test/rivers", version: 1 });

    const res = await askGate(server.url, links);
    const answer = linksResponse.parse(await res.json());
    expect(answer.files.map((f) => f.path)).toEqual(["flows.parquet", "sites.csv"]);
    expect(await (await fetch(answer.files[1]!.url)).text()).toBe(CSV);
    // The public can check all of it against the owner's own account.
    const record = (await readRecord(NSID.dataset, "rivers")).value;
    expect(record).toEqual(answer.dataset);
    expect(record.latest.manifest.sha256).toBe(answer.manifest.sha256);
    expect(record.locations).toContainEqual({ type: "gate", url: server.url });
    const version = (await readRecord(NSID.version, versionRkey("rivers", 1))).value;
    expect(version).toEqual(answer.version);
    expect(version.note).toBe("The first");
    const { datasets } = await maya.get("/public/datasets");
    expect(datasets).toHaveLength(1);
    expect(datasets[0].owner).toEqual({ did: owner.did, handle: "maya.test" });
  }, 30_000);

  test("a second version keeps the unchanged file without sending it again", async () => {
    const started = await maya.post<DatasetDetail>("/datasets/rivers/draft", { from: "latest" });
    expect(started.draft!.files.map((f) => f.status)).toEqual(["ready", "ready"]);
    await maya.upload("rivers", { "sites.csv": `${CSV}C,3\n` });
    expect(await maya.post("/datasets/rivers/publish")).toMatchObject({ version: 2 });
    const [first, second] = await Promise.all(
      [1, 2].map((n) => maya.get(`/datasets/rivers/versions/${n}`)),
    );
    const hash = (v: any, path: string) => v.files.find((f: any) => f.path === path).sha256;
    expect(hash(second, "flows.parquet")).toBe(hash(first, "flows.parquet"));
    expect(hash(second, "sites.csv")).not.toBe(hash(first, "sites.csv"));
    // The old version is still there.
    const old = await fetch(`${server.url}/igloo/v1/files/${owner.did}/rivers/1/sites.csv`);
    expect(await old.text()).toBe(CSV);
  }, 30_000);

  test("a token for one dataset publishes to it and no other", async () => {
    const { secret, token } = await maya.post("/tokens", {
      name: "CI",
      datasets: ["rivers"],
      actions: ["publish", "read"],
    });
    expect(secret).toStartWith(token.prefix);
    tool = new Tool(server.url, secret);
    const me = whoamiResponse.parse(await tool.call("GET", "whoami"));
    expect(me).toMatchObject({
      owner: owner.did,
      handle: "maya.test",
      token: { name: "CI", datasets: ["rivers"], actions: ["publish", "read"] },
      readOnly: false,
      root: { bucket: server.bucketName },
    });

    const v3 = await tool.publish(owner.did, "rivers", { "sites.csv": CSV, "new.csv": "a\n1\n" });
    expect(v3.version).toBe(3);
    // The first version's CSV was still in the bucket.
    expect(v3.sent).toHaveLength(2);
    // What the browser wrote about the dataset is kept.
    expect((await readRecord(NSID.dataset, "rivers")).value).toMatchObject({ title: "Rivers" });
    // Asking again gives the same answer, not a fourth version.
    const { manifest, sent: _sent, ...same } = v3;
    const again = { dataset: "rivers", private: false, manifest };
    expect(await tool.call("POST", "publish", again)).toEqual<object>(same);

    expect(await refusal(tool.publish(owner.did, "lakes", { "a.csv": "a" }))).toBe(
      "403 NotAllowed",
    );
    const object = { kind: "blob", sha256: "0".repeat(64), size: 1 };
    for (const [method, path, body] of [
      ["POST", "uploads", { dataset: "lakes", objects: [object] }],
      [
        "POST",
        "uploads/complete",
        { dataset: "lakes", key: "k", id: "i", parts: [{ n: 1, etag: "e" }] },
      ],
      ["POST", "publish", { ...again, dataset: "lakes" }],
      ["GET", "next-version?dataset=lakes"],
      // The right dataset, but not an action it has.
      ["GET", "members?dataset=rivers"],
      ["POST", "members", { dataset: "rivers", add: ["lee.test2"] }],
    ] as const) {
      expect(await refusal(tool.call(method, path, body))).toBe("403 NotAllowed");
    }
    expect((await readRecord(NSID.dataset, "lakes")).status).toBe(400);
    expect(await refusal(new Tool(server.url, `${secret}x`).call("GET", "whoami"))).toBe(
      "401 InvalidToken",
    );
    // The database has the token's hash and not the token.
    const database = await server.database();
    expect(database.includes(token.prefix)).toBe(true);
    expect(database.includes(secret)).toBe(false);
  }, 30_000);

  test("a manifest that says something else than the request is refused", async () => {
    const manifest = (await maya.get<DatasetDetail>("/datasets/rivers")).versions[0]!.manifest;
    const publish = (body: object) =>
      refusal(tool.call("POST", "publish", { dataset: "rivers", private: false, ...body }));
    expect(await publish({ manifest: { ...manifest, sha256: "0".repeat(64) } })).toMatch(/^400 /);
    expect(await publish({ manifest, private: true })).toBe("409 VisibilityFixed");
    expect(await refusal(tool.call("POST", "publish", { dataset: "Not a slug" }))).toMatch(/^400 /);
  });

  const ask = async (reader: TestAccount, extra: object = {}) =>
    askGate(server.url, {
      owner: owner.did,
      dataset: "secrets",
      files: "*",
      delegationToken: await getDelegationToken(reader.call, spaceUri(owner.did, "secrets")),
      ...extra,
    });

  test("a private dataset, for one member", async () => {
    await maya.post("/datasets", { slug: "secrets", title: "Quiet", private: true });
    await maya.upload("secrets", { "s.csv": CSV });
    const published = await maya.post("/datasets/secrets/publish");
    expect(published.uri).toStartWith("at:space/");
    // Its name is nowhere in public.
    for (const collection of [NSID.dataset, NSID.version]) {
      const res = await fetch(
        `${owner.pds}/xrpc/com.atproto.repo.listRecords?repo=${owner.did}&collection=${collection}`,
      );
      expect(await res.text()).not.toContain("secrets");
    }
    expect(JSON.stringify(await maya.get("/public/datasets"))).not.toContain("secrets");
    expect((await ask(network.member)).status).toBe(404);

    const added = await maya.post("/datasets/secrets/members", { add: [network.member.handle] });
    expect(added.members).toEqual([{ did: network.member.did, handle: network.member.handle }]);
    const res = await ask(network.member);
    const { files } = linksResponse.parse(await res.json());
    const part = await fetch(files[0]!.url, { headers: { range: "bytes=5-8" } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe(CSV.slice(5, 9));

    const refused = await ask(network.stranger);
    const missing = await askGate(server.url, { owner: owner.did, dataset: "nope", files: "*" });
    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe(await missing.text());
  }, 30_000);

  test("a member who is removed is refused at the next request", async () => {
    const removed = await maya.post("/datasets/secrets/members", { remove: [network.member.did] });
    expect(removed.members).toEqual([]);
    expect(removed.limits.linkSeconds).toBe(300);
    expect((await ask(network.member)).status).toBe(404);
    await server.settle();
    const { entries } = await maya.get("/gate-log?dataset=secrets");
    expect(entries[0]).toMatchObject({ allowed: false, dataset: "secrets", action: "links" });
    expect(entries.some((e: any) => e.allowed && e.reader === network.member.did)).toBe(true);
  }, 30_000);

  test("files already in the bucket are published where they are", async () => {
    await server.put("pipeline/2026/a.csv", CSV);
    await server.put("pipeline/2026/b/c.csv", "x\n1\n");
    const { objects } = await maya.get("/bucket?prefix=pipeline/");
    expect(objects.map((o: any) => o.key)).toEqual([
      "pipeline/2026/a.csv",
      "pipeline/2026/b/c.csv",
    ]);
    await maya.post("/datasets", { slug: "pipeline", title: "Pipeline" });
    await maya.post("/datasets/pipeline/draft/register", { prefix: "pipeline/2026" });
    await maya.post("/datasets/pipeline/publish");
    const { files } = await maya.get("/datasets/pipeline/versions/1");
    expect(files.map((f: any) => [f.path, f.key])).toEqual([
      ["a.csv", "pipeline/2026/a.csv"],
      ["b/c.csv", "pipeline/2026/b/c.csv"],
    ]);
  }, 30_000);

  test("changing the description changes the record and no version", async () => {
    await maya.call("PATCH", "/datasets/pipeline", { title: "Better", tags: ["water"] });
    const record = (await readRecord(NSID.dataset, "pipeline")).value;
    expect(record).toMatchObject({ title: "Better", tags: ["water"], latest: { version: 1 } });
    await maya.call("PATCH", "/datasets/pipeline", { title: null });
    expect((await readRecord(NSID.dataset, "pipeline")).value.title).toBeUndefined();
  });

  test("a tool reads versions and edits the description and locations", async () => {
    const { secret } = await maya.post("/tokens", {
      name: "reader",
      datasets: ["*"],
      actions: ["read"],
    });
    const reader = new Tool(server.url, secret);
    const { versions } = versionsResponse.parse(await tool.call("GET", "versions?dataset=rivers"));
    expect(versions.map((v) => v.version)).toEqual([3, 2, 1]);
    const secrets = versionsResponse.parse(await reader.call("GET", "versions?dataset=secrets"));
    expect(secrets).toMatchObject({ private: true, versions: [{ version: 1 }] });
    expect(await refusal(tool.call("GET", "versions?dataset=secrets"))).toBe("403 NotAllowed");
    expect(await refusal(reader.call("GET", "versions?dataset=nope"))).toBe("404 NotFound");

    const edit = { dataset: "rivers", meta: { description: "From a tool", title: "" } };
    const edited = toolDataset.parse(await tool.call("POST", "metadata", edit));
    expect(edited.dataset).toMatchObject({ description: "From a tool", latest: { version: 3 } });
    expect(edited.dataset.title).toBeUndefined();
    expect((await readRecord(NSID.dataset, "rivers")).value.description).toBe("From a tool");
    await tool.call("POST", "metadata", { dataset: "rivers", meta: { title: "Rivers" } });

    const mirror = { type: "https" as const, url: "https://mirror.example.org/rivers" };
    const change = (body: object) => tool.call("POST", "locations", { dataset: "rivers", ...body });
    const gate = { type: "gate", url: server.url };
    const added = toolDataset.parse(await change({ add: [mirror] }));
    expect(added.dataset.locations).toEqual([gate, mirror] as never);
    const { value } = await readRecord(NSID.dataset, "rivers");
    expect(value.locations).toEqual([gate, mirror]);
    // Adding it again changes nothing, not even the time of the last change.
    await change({ add: [mirror] });
    expect((await readRecord(NSID.dataset, "rivers")).value).toEqual(value);
    // It survives the next change to the record, and the console shows whose is whose.
    await maya.call("PATCH", "/datasets/rivers", { tags: ["water"] });
    const { dataset } = await maya.get<DatasetDetail>("/datasets/rivers");
    expect(dataset.locations).toEqual([
      { type: "gate", url: server.url, own: true },
      { ...mirror, own: false },
    ]);

    expect(await refusal(change({ remove: [server.url] }))).toBe("400 InvalidRequest");
    expect(await refusal(change({}))).toBe("400 InvalidRequest");
    for (const url of [
      "http://plain.example.org",
      "https://u:p@example.org",
      "javascript:alert(1)",
    ]) {
      expect(await refusal(change({ add: [{ type: "https", url }] }))).toBe("400 InvalidRequest");
    }
    const many = Array.from({ length: 15 }, (_, i) => ({
      type: "gate",
      url: `https://m${i}.test`,
    }));
    expect(await refusal(change({ add: many }))).toBe("400 InvalidRequest");
    expect((await readRecord(NSID.dataset, "rivers")).value.locations).toHaveLength(2);
    // A private dataset's files are never where anyone can read them.
    expect(await refusal(maya.post("/datasets/secrets/locations", { add: [mirror] }))).toBe(
      "409 PublicBucket",
    );
    const removed = await maya.post<DatasetDetail>("/datasets/rivers/locations", {
      remove: [mirror.url],
    });
    expect(removed.dataset.locations).toEqual([{ type: "gate", url: server.url, own: true }]);
    expect(removed.versions).toHaveLength(3);
    expect((await readRecord(NSID.dataset, "rivers")).value.locations).toEqual([gate]);

    for (const [path, body] of [
      ["metadata", { dataset: "rivers", meta: { title: "x" } }],
      ["locations", { dataset: "rivers", add: [mirror] }],
    ] as const) {
      expect(await refusal(reader.call("POST", path, body))).toBe("403 NotAllowed");
      expect(await refusal(tool.call("POST", path, { ...body, dataset: "secrets" }))).toBe(
        "403 NotAllowed",
      );
    }
    await maya.call("DELETE", `/tokens/${(await maya.get("/tokens")).tokens[0].id}`);
  }, 30_000);

  test("unpublishing removes the records and keeps the files", async () => {
    const { dataset } = await maya.post<DatasetDetail>("/datasets/pipeline/unpublish");
    expect(dataset.state).toBe("unpublished");
    expect((await readRecord(NSID.dataset, "pipeline")).status).toBe(400);
    expect((await readRecord(NSID.version, versionRkey("pipeline", 1))).status).toBe(400);
    const links = { owner: owner.did, dataset: "pipeline", files: "*" };
    expect((await askGate(server.url, links)).status).toBe(404);
    expect(await server.exists("pipeline/2026/a.csv")).toBe(true);
    await maya.call("DELETE", "/datasets/pipeline");
    expect(await refusal(maya.get("/datasets/pipeline"))).toBe("404 NotFound");
  });

  test("a revoked token stops working", async () => {
    const { tokens } = await maya.get("/tokens");
    await maya.call("DELETE", `/tokens/${tokens[0].id}`);
    expect(await refusal(tool.call("GET", "whoami"))).toBe("401 InvalidToken");
  });

  test("large files go up in parts, from a tool and from the browser", async () => {
    const { secret, token } = await maya.post("/tokens", {
      name: "t",
      datasets: ["big"],
      actions: ["publish"],
    });
    const tool = new Tool(server.url, secret);
    const data = new Uint8Array(65 * 1024 * 1024).fill(7);
    const send = async ({ partSize, parts }: NonNullable<UploadInstruction["upload"]>) =>
      Promise.all(
        parts.map(async ({ n, url }) => {
          const body = data.slice((n - 1) * partSize, n * partSize);
          const res = await fetch(url, { method: "PUT", body });
          expect(res.status).toBe(200);
          return { n, etag: res.headers.get("etag")! };
        }),
      );

    const sha256 = await manifestSha256(data);
    const object = { kind: "blob", sha256, size: data.length };
    const start = async () =>
      (await tool.call("POST", "uploads", { dataset: "big", objects: [object] })).objects[0];
    const target = await start();
    expect(target.upload.parts).toHaveLength(2);
    const complete = (parts: object[], extra: object = {}) =>
      tool.call("POST", "uploads/complete", {
        dataset: "big",
        key: target.key,
        id: target.upload.id,
        parts,
        ...extra,
      });
    expect(await refusal(complete([{ n: 1, etag: '"wrong"' }]))).toBe("400 IncompleteUpload");
    const parts = await send(target.upload);
    expect(await refusal(complete(parts, { key: "elsewhere" }))).toBe("404 NoSuchUpload");
    await complete(parts);
    expect(await start()).toEqual({ key: blobKey(sha256), exists: true });

    await maya.post("/datasets", { slug: "browser" });
    data[0] = 8; // Other bytes, so other content.
    const { uploads } = await maya.post<{ uploads: UploadInstruction[] }>(
      "/datasets/browser/draft/uploads",
      { files: [{ path: "big.bin", size: data.length }] },
    );
    const [{ file, upload }] = uploads as [UploadInstruction];
    const done = await maya.post(`/datasets/browser/draft/uploads/${file.id}/complete`, {
      parts: await send(upload!),
    });
    const hash = await manifestSha256(data);
    for (let i = 0; i < 100 && done.file.status === "processing"; i++) {
      await Bun.sleep(100);
      done.file = (await maya.get("/datasets/browser")).draft.files[0];
    }
    expect(done.file).toMatchObject({ status: "ready", sha256: hash });
    // It moved from where it landed to its content address.
    await server.settle();
    expect(await server.exists(blobKey(hash))).toBe(true);
    expect(await server.keys("igloo/v1/uploads/")).toEqual([]);
    await maya.call("DELETE", "/datasets/browser");
    await maya.call("DELETE", `/tokens/${token.id}`);
  }, 60_000);

  test("everything comes back after losing the database", async () => {
    const before = await maya.get("/datasets");
    await server.loseDatabase();
    expect(await refusal(maya.get("/datasets"))).toBe("401 SignedOut");
    expect(
      (await askGate(server.url, { owner: owner.did, dataset: "rivers", files: "*" })).status,
    ).toBe(404);
    await maya.signIn(owner, SETUP_CODE);
    await server.settle(); // Claiming rebuilds by itself.
    const result = await maya.post<RebuildResult>("/instance/rebuild");
    expect(result.skipped).toEqual([]);
    expect(result.error).toBeUndefined();
    expect(result.datasets).toContainEqual({ slug: "rivers", private: false, versions: 3 });
    expect(result.datasets).toContainEqual({ slug: "secrets", private: true, versions: 1 });
    const after = await maya.get("/datasets");
    const summary = (list: any) =>
      list.datasets
        .map(({ slug, title, state, latest }: any) => [slug, title, state, latest.pinned])
        .sort();
    expect(summary(after)).toEqual(summary(before));
    const answer = linksResponse.parse(
      await (await askGate(server.url, { owner: owner.did, dataset: "rivers", files: "*" })).json(),
    );
    expect(answer.version.version).toBe(3);
    // The private one is private still, and its owner can read it.
    expect((await ask(owner)).status).toBe(200);
    expect((await ask(network.stranger)).status).toBe(404);
    expect((await maya.get<InstanceDetail>("/instance")).warnings.map((w) => w.code)).toEqual([]);
  }, 60_000);
}
