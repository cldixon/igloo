/** The whole journey on the Worker, and what only the Worker does. */
import type { TestNetwork } from "@igloo/spaces/testing";
import { linkSigner } from "@igloo/storage/r2";
import { describe, expect, test } from "bun:test";
import { journey } from "./journey.ts";
import { Browser } from "./support.ts";
import { SECRET, startWorker, type TestWorker } from "./worker.ts";

let worker: TestWorker;
let network: TestNetwork;

journey(async (started) => {
  network = started;
  worker = await startWorker(network);
  return {
    url: worker.url,
    bucketName: worker.bucketName,
    put: (key, text) => worker.bucket.put(key, text),
    exists: async (key) => (await worker.bucket.head(key)) !== null,
    keys: async (prefix) =>
      (await worker.bucket.list({ prefix })).objects.map((object) => object.key),
    // There is no way in to ask. The gate's log is written a second after the request.
    settle: () => Bun.sleep(1500),
    database: () => worker.database(),
    async loseDatabase() {
      await worker.stop();
      worker = await worker.restart({ loseDatabase: true });
    },
    stop: () => worker.remove(),
  };
});

describe("links to the bucket", () => {
  // The Worker's own, made here with the secret it was started with.
  const signer = () => linkSigner(SECRET, worker.url);
  const soon = () => Math.floor(Date.now() / 1000) + 60;
  const text = "0123456789";

  test("read a file, whole or in part, as HTTP says", async () => {
    await worker.bucket.put("some/a b#ü.txt", text);
    const url = await signer().sign({ op: "get", key: "some/a b#ü.txt", expires: soon() });
    const whole = await fetch(url);
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe(text);
    // Whatever is in the file, it is never a page of the console's site.
    expect(whole.headers.get("content-security-policy")).toStartWith("sandbox");
    expect(whole.headers.get("content-disposition")).toStartWith("attachment");
    expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
    expect(whole.headers.get("access-control-allow-origin")).toBe("*");

    const head = await fetch(url, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe("10");
    expect(head.headers.get("accept-ranges")).toBe("bytes");

    for (const [range, status, body, sent] of [
      ["bytes=0-0", 206, "0", "bytes 0-0/10"],
      ["bytes=4-", 206, "456789", "bytes 4-9/10"],
      ["bytes=8-99", 206, "89", "bytes 8-9/10"],
      ["bytes=-3", 206, "789", "bytes 7-9/10"],
      ["bytes=-99", 206, text, "bytes 0-9/10"],
      ["bytes=0-1,3-4", 200, text, null],
      ["bytes=3-1", 200, text, null],
    ] as const) {
      const res = await fetch(url, { headers: { range } });
      expect([range, res.status, await res.text()]).toEqual([range, status, body]);
      expect(res.headers.get("content-range")).toBe(sent);
    }
    const past = await fetch(url, { headers: { range: "bytes=10-" } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */10");
    const etag = whole.headers.get("etag")!;
    const ifRange = (value: string) =>
      fetch(url, { headers: { range: "bytes=0-1", "if-range": value } });
    expect((await ifRange(etag)).status).toBe(206);
    expect((await ifRange('"other"')).status).toBe(200);

    const gone = await signer().sign({ op: "get", key: "some/none.txt", expires: soon() });
    expect((await fetch(gone)).status).toBe(404);
  });

  test("allow what they were made for and nothing else", async () => {
    await worker.bucket.put("private/a.txt", text);
    const good = await signer().sign({ op: "get", key: "private/a.txt", expires: soon() });
    const change = (edit: (url: URL) => unknown) => {
      const url = new URL(good);
      edit(url);
      return url.href;
    };
    for (const bad of [
      change((u) => (u.pathname = u.pathname.replace("a.txt", "b.txt"))),
      change((u) => (u.pathname = u.pathname.replace("private/", "private%2F../private/"))),
      change((u) => u.searchParams.set("expires", String(soon() + 9999))),
      change((u) => u.searchParams.append("expires", String(soon() + 9999))),
      change((u) => u.searchParams.set("filename", "x.html")),
      change((u) => u.searchParams.set("extra", "1")),
      change((u) => u.searchParams.delete("signature")),
      change((u) => u.searchParams.set("signature", "")),
      change((u) => u.searchParams.set("op", "put")),
      change((u) => (u.search = "")),
      await signer().sign({ op: "get", key: "private/a.txt", expires: soon() - 120 }),
      await linkSigner("another secret of the same length", worker.url).sign({
        op: "get",
        key: "private/a.txt",
        expires: soon(),
      }),
    ]) {
      expect([bad, (await fetch(bad)).status]).toEqual([bad, 403]);
    }
    for (const method of ["PUT", "POST", "DELETE"]) {
      expect((await fetch(good, { method, ...(method === "PUT" && { body: "x" }) })).status).toBe(
        403,
      );
    }
    expect(await (await worker.bucket.get("private/a.txt"))!.text()).toBe(text);
  });

  test("take an upload of the promised size and content only", async () => {
    const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const link = (change = {}) =>
      signer().sign({ op: "put", key: "up.txt", expires: soon(), size: 10, sha256, ...change });
    const put = async (url: string, body: string) =>
      (await fetch(url, { method: "PUT", body })).status;
    expect(await put(await link(), "short")).toBe(400);
    expect(await put(await link(), "9876543210")).toBe(400);
    expect(await worker.bucket.head("up.txt")).toBeNull();
    expect(await put(await link(), text)).toBe(200);
    expect(await put(await link({ key: "empty", size: 0, sha256: undefined }), "")).toBe(200);
    expect((await worker.bucket.head("empty"))!.size).toBe(0);
    expect((await fetch(await link())).status).toBe(403);
    const preflight = await fetch(await link(), {
      method: "OPTIONS",
      headers: { "access-control-request-method": "PUT" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PUT");
  });
});

test("pages have their security headers, at any address the console draws", async () => {
  for (const path of ["/", "/admin", "/admin/datasets/rivers", "/index.html"]) {
    const res = await fetch(worker.url + path);
    expect([path, res.status]).toEqual([path, 200]);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toContain("script-src");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  }
  expect((await fetch(`${worker.url}/admin`, { method: "POST" })).status).toBe(404);
  const script = /\/_app\/immutable\/[^"]+\.js/.exec(await (await fetch(worker.url)).text())![0];
  const res = await fetch(worker.url + script);
  expect(res.headers.get("content-type")).toContain("javascript");
});

test("signs in still after a restart, and makes one setup code when it has none", async () => {
  const own = await startWorker(network, { IGLOO_SETUP_CODE: "" });
  let running = own;
  try {
    const code = async () => {
      await (await fetch(`${running.url}/api/status`)).text();
      for (let i = 0; i < 50 && !running.log.length; i++) await Bun.sleep(50);
      return /setup code: (\S+)/.exec(running.log.join("\n"))![1]!;
    };
    const first = await code();
    await running.stop();
    running = await running.restart();
    expect(await code()).toBe(first);
    const maya = new Browser(running.url);
    expect(await maya.signIn(network.owner, first)).toBe("/admin");
    await running.stop();
    running = await running.restart();
    expect((await maya.get("/status")).account.did).toBe(network.owner.did);
  } finally {
    await running.remove();
  }
}, 30_000);

test("without its secret it says what to do, and answers nothing else", async () => {
  const bare = await startWorker(network, { IGLOO_SECRET: "" });
  try {
    for (const path of ["/", "/api/status", "/igloo/v1/objects/a"]) {
      const res = await fetch(bare.url + path);
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("bun run deploy");
    }
  } finally {
    await bare.remove();
  }
}, 30_000);
