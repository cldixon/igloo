/**
 * Regression tests for docs/security-review.md, against the real server. The
 * gate's own are in src/gate/gate.test.ts, and the ones for a shared instance
 * with uploads off are in multi.test.ts.
 */
import {
  blobKey,
  manifestKey,
  manifestSha256,
  outboardKey,
  serializeManifest,
  type ManifestFile,
} from "@igloo/lexicon";
import { approveSignIn, startTestNetwork, type TestNetwork } from "@igloo/spaces/testing";
import { startS3Server, type TestBucket, type TestS3Server } from "@igloo/storage/testing";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsole } from "../src/api/console.ts";
import { clientOf } from "../src/client.ts";
import type { InstanceDetail } from "../src/shared/types.ts";
import { contentSecurityPolicy } from "../src/csp.ts";
import { staticFiles } from "../src/static.ts";
import {
  askGate,
  Browser,
  refusal,
  SETUP_CODE,
  startInstance,
  Tool,
  type TestInstance,
} from "./support.ts";

let network: TestNetwork;
let s3: TestS3Server;
let bucket: TestBucket;
let server: TestInstance;
let maya: Browser;
let tool: Tool;
/** Everything the server wrote to its log. */
const logged: string[] = [];
const spies = (["log", "warn", "error"] as const).map((level) =>
  spyOn(console, level).mockImplementation((...args) => void logged.push(args.join(" "))),
);

beforeAll(async () => {
  [network, s3] = await Promise.all([startTestNetwork(), startS3Server()]);
  bucket = await s3.createBucket(network.owner.did);
  server = await startInstance(network, {
    ...bucket.env,
    IGLOO_CLIENT_IP_HEADER: "x-real-ip",
  });
  maya = new Browser(server.url);
  await maya.signIn(network.owner, SETUP_CODE);
  const { secret } = await maya.post("/tokens", {
    name: "t",
    datasets: ["mine"],
    actions: ["publish"],
  });
  tool = new Tool(server.url, secret);
}, 120_000);
afterAll(async () => {
  await server?.remove();
  await Promise.all([network?.stop(), s3?.stop()]);
  for (const spy of spies) spy.mockRestore();
}, 30_000);

describe("signing in", () => {
  test("only the browser that started it can finish it", async () => {
    const login = async (browser: Browser) =>
      (await browser.post<{ url: string }>("/auth/login", { handle: network.owner.handle })).url;
    const attacker = new Browser(server.url);
    const callback = await approveSignIn(await login(attacker), network.owner);
    const finish = (cookie: string) => fetch(callback, { redirect: "manual", headers: { cookie } });

    const victim = new Browser(server.url);
    for (const cookie of ["", "igloo_sign_in=nonsense"]) {
      const res = await finish(cookie);
      expect(res.headers.get("location")).toBe("/admin?error=sign_in_failed");
      expect(res.headers.getSetCookie().join()).not.toContain("igloo_session");
    }
    await login(victim); // Even while signing in itself.
    expect((await finish(victim.cookie)).headers.get("location")).toContain("error=");
    // Refusing them used nothing up: the one who started it still can.
    expect((await finish(attacker.cookie)).headers.get("location")).toBe("/admin");
    // And only once.
    expect((await finish(attacker.cookie)).headers.get("location")).toContain("error=");
  });

  test("takes a handle or a DID, never an address to fetch", async () => {
    for (const handle of [
      "https://evil.example.com",
      "http://127.0.0.1:9000",
      "localhost",
      "a b",
    ]) {
      expect(await refusal(maya.post("/auth/login", { handle }))).toBe("400 SignInFailed");
    }
  });

  test("can't be started without end by one stranger", async () => {
    const from = (ip: string) =>
      refusal(maya.call("POST", "/auth/login", { handle: "nobody.test" }, { "x-real-ip": ip }));
    let last = "";
    for (let i = 0; i < 25 && last !== "429 TooManyAttempts"; i++) last = await from("203.0.113.1");
    expect(last).toBe("429 TooManyAttempts");
    expect(await from("203.0.113.2")).toBe("400 SignInFailed");
  }, 30_000);

  test("a server on the internet doesn't call addresses on its own network", async () => {
    // The test network's directory is named in the settings; the PDS it points to is not.
    const other = await startInstance(network, {
      ...bucket.env,
      IGLOO_PUBLIC_URL: "https://data.example.com",
    });
    try {
      const owner = [network.member, network.stranger].find(
        ({ pds }) => pds !== network.handleResolver,
      )!;
      const { fetch: safe, identity } = other.instance;
      expect((await identity.resolve(owner.did)).pds).toBe(owner.pds);
      for (const url of [owner.pds, "http://169.254.169.254/latest", "https://10.0.0.1/"]) {
        await expect(safe(url)).rejects.toThrow("Refusing");
      }
      const res = await fetch(`http://127.0.0.1:${other.env.PORT}/api/auth/login`, {
        method: "POST",
        headers: { origin: "https://data.example.com" },
        body: JSON.stringify({ handle: owner.handle, setupCode: SETUP_CODE }),
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
    } finally {
      await other.remove();
    }
  }, 30_000);
});

test("every route that changes something needs the session and the console's own origin", async () => {
  const routes = createConsole(server.instance).routes.filter(
    ({ method }) => !["GET", "ALL"].includes(method),
  );
  expect(routes.length).toBeGreaterThan(20);
  const call = async (method: string, path: string, headers: Record<string, string>) => {
    const res = await fetch(`${server.url}${path.replace(/:\w+/g, "x")}`, {
      method,
      headers,
      body: "{}",
    });
    return `${res.status} ${((await res.json()) as { error?: string }).error}`;
  };
  for (const { method, path } of routes) {
    for (const origin of [
      undefined,
      "null",
      "https://evil.example.com",
      `${server.url}.evil.com`,
    ]) {
      const headers = { cookie: maya.cookie, ...(origin && { origin }) };
      expect([path, await call(method, path, headers)]).toEqual([path, "403 CrossOrigin"]);
    }
    if (path.startsWith("/api/auth/")) continue;
    expect([path, await call(method, path, { origin: server.url })]).toEqual([
      path,
      "401 SignedOut",
    ]);
  }
});

describe("uploads and publishing with a token for one dataset", () => {
  const upload = (object: object) =>
    tool.call("POST", "uploads", { dataset: "mine", objects: [object] });

  test("can't replace what is already at a key", async () => {
    const blake3 = "c".repeat(64);
    await bucket.store.put(outboardKey(blake3), "another dataset's");
    const object = { kind: "outboard", blake3, size: 64 };
    expect(await refusal(upload(object))).toBe("409 KeyTaken");
    // When the bucket checks the hash itself, sending it again can only repair it.
    expect((await upload({ ...object, sha256: "d".repeat(64) })).objects[0].exists).toBe(false);

    // A large file: the bucket doesn't check parts, so not even with a hash.
    const sha256 = "e".repeat(64);
    const large = { kind: "blob", sha256, size: 65 * 1024 * 1024 };
    const { objects } = await upload(large);
    await bucket.store.put(blobKey(sha256), "arrived meanwhile");
    expect(await refusal(upload(large))).toBe("409 KeyTaken");
    const { key, upload: started } = objects[0];
    const complete = {
      dataset: "mine",
      key,
      id: started.id,
      parts: [{ n: 1, etag: '"x"' }],
    };
    expect(await refusal(tool.call("POST", "uploads/complete", complete))).toBe("409 KeyTaken");
    expect(await (await bucket.store.get(key)).text()).toBe("arrived meanwhile");
  });

  test("can't ask for more parts than is reasonable", async () => {
    const huge = (i: number) => ({
      kind: "blob",
      sha256: String(i).padStart(64, "0"),
      size: 5 * 1024 ** 4,
    });
    const objects = Array.from({ length: 10 }, (_, i) => huge(i));
    expect(await refusal(tool.call("POST", "uploads", { dataset: "mine", objects }))).toBe(
      "400 InvalidRequest",
    );
  });

  test("can't publish another dataset's file from Igloo's folder", async () => {
    const data = new TextEncoder().encode("private");
    const secret = blobKey(await manifestSha256(data));
    await bucket.store.put(secret, data);
    const publish = async (key: string) => {
      const files: ManifestFile[] = [
        { path: "a.csv", key, size: data.length, sha256: "0".repeat(64) },
      ];
      const bytes = serializeManifest({
        igloo: 1,
        owner: network.owner.did,
        dataset: "mine",
        version: 1,
        createdAt: new Date().toISOString(),
        files,
      });
      const manifest = { sha256: await manifestSha256(bytes), size: bytes.length };
      await bucket.store.put(manifestKey(manifest.sha256), bytes);
      return refusal(tool.call("POST", "publish", { dataset: "mine", private: false, manifest }));
    };
    expect(await publish(secret)).toBe("400 InvalidManifest");
    expect(await publish(manifestKey("1".repeat(64)))).toBe("400 InvalidManifest");
    expect(await publish("igloo/v1/uploads/x")).toBe("400 InvalidManifest");
  });
});

describe("limits on the gate", () => {
  const ask = (ip: string, dataset: string) =>
    fetch(`${server.url}/igloo/v1/links`, {
      method: "POST",
      headers: { "x-real-ip": ip },
      body: JSON.stringify({ owner: network.owner.did, dataset, files: "*" }),
    });

  test("one caller is slowed down, whatever they ask about, and others aren't", async () => {
    await maya.post("/datasets", { slug: "hush", private: true });
    await maya.upload("hush", { "a.csv": "a\n1\n" });
    await maya.post("/datasets/hush/publish");
    let statuses: number[] = [];
    for (let i = 0; i < 310; i++) statuses.push((await ask("203.0.113.9", "hush")).status);
    expect(statuses.slice(0, 300).every((status) => status === 404)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    const [real, missing] = [await ask("203.0.113.9", "hush"), await ask("203.0.113.9", "nope")];
    expect(missing.status).toBe(429);
    expect((await real.json()) as object).toMatchObject({ error: "RateLimited" });
    expect(real.headers.get("access-control-allow-origin")).toBe("*");
    expect((await ask("203.0.113.10", "hush")).status).toBe(404);
  }, 30_000);

  test("a private dataset's refusal takes no longer than a missing one's", async () => {
    // Give it a long history, so that reading it would show.
    const { db } = server.instance;
    const { did } = network.owner;
    const row = await db
      .prepare("SELECT * FROM versions WHERE owner = ? AND slug = 'hush'")
      .bind(did)
      .first<Record<string, string | number | null>>();
    const names = Object.keys(row!);
    const insert = `INSERT INTO versions (${names}) VALUES (${names.map(() => "?")})`;
    const number = (n: number) => names.map((name) => (name === "number" ? n : row![name]!));
    await db.batch(
      Array.from({ length: 2000 }, (_, i) => db.prepare(insert).bind(...number(i + 2))),
    );
    const time = { hush: [] as number[], nope: [] as number[] };
    for (let i = 0; i < 400; i++) {
      for (const name of ["hush", "nope"] as const) {
        const start = performance.now();
        await (await ask(`198.51.100.${i % 200}`, name)).text();
        time[name].push(performance.now() - start);
      }
    }
    const median = (list: number[]) => list.sort((a, b) => a - b)[list.length / 2]!;
    const [hush, nope] = [median(time.hush), median(time.nope)];
    process.stdout.write(
      `refused in ${hush.toFixed(3)} ms (private), ${nope.toFixed(3)} ms (none)\n`,
    );
    // Reading 2,000 versions takes several milliseconds.
    expect(Math.abs(hush - nope)).toBeLessThan(1);
    await db.prepare("DELETE FROM versions WHERE slug = 'hush' AND number > 1").run();
  }, 30_000);

  test("noise can't push who read a private dataset out of the log", async () => {
    const { gateLog } = server.instance;
    const { did: owner } = network.owner;
    const entry = { owner, dataset: "hush", action: "links" } as const;
    gateLog.add({ ...entry, allowed: true, reader: network.member.did });
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 5000; i++) gateLog.add({ ...entry, allowed: false, reason: "NoToken" });
      // A real reader is noted even when the queue is full of noise.
      gateLog.add({ ...entry, allowed: true, reader: network.member.did, version: round + 1 });
      await gateLog.flush();
    }
    const { results } = await server.instance.db
      .prepare("SELECT reader IS NULL AS noise, count(*) AS n FROM gate_log GROUP BY 1 ORDER BY 1")
      .all<{ noise: number; n: number }>();
    expect(results).toEqual([
      { noise: 0, n: 4 },
      { noise: 1, n: 10_000 },
    ]);
  }, 30_000);
});

test("only a named proxy's header says who is asking, and only its last entry", () => {
  const headers = new Headers({
    "x-forwarded-for": "1.1.1.1, 203.0.113.7",
    "x-real-ip": "9.9.9.9",
  });
  expect(clientOf(headers, "198.51.100.1", undefined)).toBe("198.51.100.1");
  expect(clientOf(headers, "198.51.100.1", "x-forwarded-for")).toBe("203.0.113.7");
  // Behind a proxy that isn't named, everyone would look like the proxy.
  expect(clientOf(headers, "172.17.0.1", undefined)).toBeNull();
  expect(clientOf(new Headers(), "172.17.0.1", "x-real-ip")).toBeNull();
});

test("a new IGLOO_SECRET signs the instance out of the account, and signing in again fixes it", async () => {
  await server.stop();
  server = await server.restart({ IGLOO_SECRET: "a different secret, also long enough" });
  const publish = () => maya.call("PATCH", "/datasets/hush", { title: "Quiet" });
  expect(await refusal(publish())).toBe("409 SignedOut");
  expect(await maya.signIn(network.owner)).toBe("/admin");
  expect(await refusal(publish())).toBe("allowed");
}, 30_000);

test("making the bucket public warns about the private datasets in it", async () => {
  const warning = async () =>
    (await maya.get<InstanceDetail>("/instance")).warnings.find((w) => w.code === "public-bucket");
  expect(await warning()).toBeUndefined();
  await server.stop();
  server = await server.restart({ IGLOO_S3_PUBLIC_URL: "https://files.example.com" });
  expect((await warning())!.message).toContain("1 private dataset");
  await server.stop();
  server = await server.restart({ IGLOO_S3_PUBLIC_URL: "" });
}, 30_000);

test("the log never has a credential, a token, a link or a key in it", async () => {
  expect(await refusal(tool.publish(network.member.did, "mine", { "a.csv": "a" }))).not.toBe(
    "allowed",
  );
  await askGate(server.url, { owner: network.owner.did, dataset: "hush", files: "*" });
  const text = logged.join("\n");
  expect(text).toContain("listening on port");
  for (const secret of [
    SETUP_CODE,
    tool.token,
    maya.cookie.split("=")[1]!,
    bucket.credentials.accessKeyId,
    bucket.credentials.secretAccessKey,
    "X-Amz-Signature",
    "igloo/v1/",
  ]) {
    expect(text.includes(secret)).toBe(false);
  }
});

describe("the pages' content security policy", () => {
  const settings = {
    publicUrl: "https://data.example.com",
    bucket: { bucket: "b", region: "auto", readOnly: false },
  };

  test("allows the start-up script by its hash, DuckDB and buckets, and nothing inline", async () => {
    const html = `<script src="/x.js"></script><script>start()</script>`;
    const policy = contentSecurityPolicy(html, settings);
    const hash = new Bun.CryptoHasher("sha256").update("start()").digest("base64");
    expect(policy).toContain(`'sha256-${hash}'`);
    expect(policy.match(/sha256-/g)).toHaveLength(1);
    const scripts = policy.split("; ").find((rule) => rule.startsWith("script-src"))!;
    expect(scripts).toContain("'wasm-unsafe-eval'");
    expect(scripts).toContain("https://cdn.jsdelivr.net");
    expect(scripts).not.toContain("unsafe-inline");
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(policy).toContain("connect-src 'self' https:;");
    expect(policy).toContain("frame-ancestors 'none'");

    const directory = await mkdtemp(join(tmpdir(), "igloo-pages-"));
    await writeFile(join(directory, "index.html"), html);
    const page = staticFiles(directory, settings)("/admin");
    expect(page.headers.get("content-security-policy")).toBe(policy);
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    await rm(directory, { recursive: true });
  });

  test("allows a bucket without https only when that is the one configured", () => {
    const endpoint = "http://minio.home.arpa:9000";
    const policy = contentSecurityPolicy("", {
      ...settings,
      bucket: { ...settings.bucket, endpoint },
    });
    expect(policy).toContain(`connect-src 'self' https: ${endpoint};`);
  });
});
