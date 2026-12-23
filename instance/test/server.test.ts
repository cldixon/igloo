/** Starting and stopping, large uploads, and a bucket the instance can only read. */
import { blobKey, manifestKey, manifestSha256, serializeManifest } from "@igloo/lexicon";
import { startTestNetwork, type TestNetwork } from "@igloo/spaces/testing";
import { startS3Server, type TestBucket, type TestS3Server } from "@igloo/storage/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SetupCode } from "../src/auth/setup-code.ts";
import type { Env } from "../src/settings.ts";
import type { InstanceDetail, SelfTestResult, UploadInstruction } from "../src/shared/types.ts";
import { askGate, Browser, freePort, refusal, SETUP_CODE, startInstance, Tool } from "./support.ts";

let network: TestNetwork;
let s3: TestS3Server;
let bucket: TestBucket;

beforeAll(async () => {
  [network, s3] = await Promise.all([startTestNetwork(), startS3Server()]);
  bucket = await s3.createBucket(network.owner.did);
}, 120_000);
afterAll(async () => {
  await Promise.all([network?.stop(), s3?.stop()]);
}, 30_000);

const SERVER = join(import.meta.dir, "../src/server.ts");
const run = (env: Env) =>
  Bun.spawn([process.execPath, SERVER], {
    env: { PATH: process.env.PATH, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });

test("a server missing its settings names all of them and stops", async () => {
  const child = run({ IGLOO_SECRET: "short-and-private" });
  expect(await child.exited).toBe(1);
  const said = await new Response(child.stderr).text();
  for (const name of ["IGLOO_PUBLIC_URL", "IGLOO_SECRET", "IGLOO_S3_BUCKET"]) {
    expect(said).toContain(name);
  }
  expect(said).not.toContain("short-and-private");
});

test("a server prints a setup code, answers, and stops cleanly when told to", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "igloo-instance-"));
  const port = await freePort();
  const child = run({
    ...bucket.env,
    PORT: String(port),
    IGLOO_PUBLIC_URL: `http://127.0.0.1:${port}`,
    IGLOO_SECRET: "a secret for tests that is long enough",
    IGLOO_DATA_DIR: join(dataDir, "made", "by-the-server"),
  });
  try {
    const health = async () => {
      for (let i = 0; i < 100; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null);
        if (res) return res.status;
        await Bun.sleep(50);
      }
    };
    expect(await health()).toBe(200);
    const started = Date.now();
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    const said = await new Response(child.stdout).text();
    expect(said).toMatch(/enter this setup code: \S{12,}/);
    expect(said).not.toContain(bucket.credentials.secretAccessKey);
  } finally {
    child.kill("SIGKILL");
    await rm(dataDir, { recursive: true, force: true });
  }
}, 20_000);

test("setup codes can't be guessed", () => {
  const code = new SetupCode("the right code");
  for (let i = 0; i < 10; i++) expect(code.check(`guess ${i}`, "203.0.113.1")).toBe(false);
  expect(code.check("the right code", "203.0.113.1")).toBe("limited");
  // A stranger guessing doesn't keep the owner out,
  expect(code.check("the right code", "203.0.113.2")).toBe(true);
  // and many strangers together don't get many guesses.
  for (let i = 0; i < 90; i++) code.check(`guess ${i}`, `198.51.100.${i}`);
  expect(code.check("the right code", "203.0.113.2")).toBe("limited");
  expect(new SetupCode("the right code").check(" the right code ")).toBe(true);
  expect(new SetupCode().generated).not.toBe(new SetupCode().generated);
});

test("large files go up in parts, from a tool and from the browser", async () => {
  const server = await startInstance(network, bucket.env);
  try {
    const maya = new Browser(server.url);
    await maya.signIn(network.owner, SETUP_CODE);
    const { secret } = await maya.post("/tokens", {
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
    await server.instance.background.idle();
    expect(await bucket.store.exists(blobKey(hash))).toBe(true);
    const lister = (await bucket.storage.listerForOwner(network.owner.did))!;
    expect((await lister.list("igloo/v1/uploads/")).objects).toEqual([]);
  } finally {
    await server.remove();
  }
}, 60_000);

test("a bucket it can only read: a pipeline stores the files, the instance publishes", async () => {
  const { did } = network.owner;
  const own = await s3.createBucket(did);
  const server = await startInstance(network, { ...own.env, IGLOO_S3_READ_ONLY: "1" });
  try {
    const maya = new Browser(server.url);
    await maya.signIn(network.owner, SETUP_CODE);
    expect((await maya.get("/status")).account).toMatchObject({ readOnly: true });
    expect((await maya.get<InstanceDetail>("/instance")).storage.readOnly).toBe(true);
    const { secret } = await maya.post("/tokens", {
      name: "t",
      datasets: ["*"],
      actions: ["publish"],
    });
    const tool = new Tool(server.url, secret);
    expect(await tool.call("GET", "whoami")).toMatchObject({ readOnly: true });
    expect(await refusal(tool.publish(did, "feed", { "a.csv": "a" }))).toBe("409 ReadOnly");
    await maya.post("/datasets", { slug: "by-hand" });
    const files = [{ path: "a.csv", size: 1 }];
    expect(await refusal(maya.post("/datasets/by-hand/draft/uploads", { files }))).toBe(
      "409 ReadOnly",
    );

    // The pipeline writes with a key of its own.
    const bytes = new TextEncoder().encode("x\n1\n");
    await own.store.put("daily/a.csv", bytes);
    const manifest = serializeManifest({
      igloo: 1,
      owner: did,
      dataset: "feed",
      version: 1,
      createdAt: new Date().toISOString(),
      files: [
        {
          path: "a.csv",
          key: "daily/a.csv",
          size: bytes.length,
          sha256: await manifestSha256(bytes),
        },
      ],
    });
    const ref = { sha256: await manifestSha256(manifest), size: manifest.length };
    const publish = () =>
      tool.call("POST", "publish", { dataset: "feed", private: false, manifest: ref });
    expect(await refusal(publish())).toMatch(/^400 /); // Not in the bucket yet.
    await own.store.put(manifestKey(ref.sha256), manifest);
    expect(await publish()).toMatchObject({ version: 1 });
    const res = await askGate(server.url, { owner: did, dataset: "feed", files: "*" });
    const { files: linked } = (await res.json()) as { files: { url: string }[] };
    expect(await (await fetch(linked[0]!.url)).text()).toBe("x\n1\n");
    const result = await maya.post<SelfTestResult>("/instance/self-test");
    const status = (name: string) => result.checks.find((c) => c.name === name)!.status;
    expect(status("gate-refuses-strangers")).toBe("pass");
  } finally {
    await server.remove();
  }
}, 30_000);
