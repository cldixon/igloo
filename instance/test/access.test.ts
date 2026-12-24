/** Who may see and do what, and how files are served. */
import type { CreatedShare, DatasetDetail, DeviceStart, FileList, Token } from "@igloo/api";
import { startS3Server, type TestBucket, type TestS3Server } from "@igloo/storage/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sampleFiles } from "./sample.ts";
import {
  addDataset,
  connect,
  Caller,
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
let anyone: Caller;

beforeAll(async () => {
  s3 = await startS3Server();
  bucket = await s3.createBucket();
  await bucket.put({
    ...sampleFiles(),
    "flows/odd/sp ace+&#?%ü.csv": "a\n1\n",
    "flows/page.html": "<script>alert(1)</script>",
    "secret/plan.csv": "a\n1\n",
    "flows2/x.csv": "a\n",
  });
  inst = await startInstance();
  owner = await signIn(inst.url);
  await connect(owner, bucket);
  // Storage on this machine is streamed unless told otherwise.
  await owner.api("PATCH", "/buckets/main", { delivery: "redirect" });
  anyone = new Caller(inst.url);
  await addDataset(owner, { slug: "flows", prefix: "flows/", title: "River flows", public: true });
  await addDataset(owner, { slug: "plan", prefix: "secret/" });
  await addDataset(owner, { slug: "one", prefix: "flows/gauges.csv", public: true });
});
afterAll(async () => {
  await inst?.remove();
  await s3?.stop();
});

/** Everything a stranger can tell from an answer. */
const seen = async (res: Response) => ({
  status: res.status,
  headers: [...res.headers].filter(([name]) => name !== "date").sort(),
  body: await res.text(),
});

describe("private and missing look the same", () => {
  test.each([
    "/api/v1/datasets/%",
    "/api/v1/datasets/%/files",
    "/api/v1/datasets/%/files?folder=nope",
    "/api/v1/datasets/%/preview",
    "/api/v1/datasets/%/preview?path=plan.csv",
    "/api/v1/datasets/%/shares",
    "/%",
    "/%/",
    "/%/2026/",
    "/%/plan.csv",
    "/%/nope.csv",
    "/%/plan.csv?stream=1",
  ])("%s", async (path) => {
    const limited = await tokenFor(owner, "write", ["flows"]);
    for (const caller of [anyone, limited]) {
      const [hidden, missing] = await Promise.all(
        ["plan", "nosuch"].map(async (slug) => seen(await caller.fetch(path.replace("%", slug)))),
      );
      expect(hidden).toEqual(missing!);
      expect(hidden!.status).toBe(404);
    }
  });

  test("for changes and HEAD too", async () => {
    for (const [method, path] of [
      ["PATCH", "/api/v1/datasets/%"],
      ["DELETE", "/api/v1/datasets/%"],
      ["POST", "/api/v1/datasets/%/refresh"],
      ["POST", "/api/v1/datasets/%/uploads"],
      ["HEAD", "/%/plan.csv"],
    ] as const) {
      const [hidden, missing] = await Promise.all(
        ["plan", "nosuch"].map(async (slug) =>
          seen(await anyone.fetch(path.replace("%", slug), { method })),
        ),
      );
      expect(hidden).toEqual(missing!);
      expect(hidden!.status).toBe(404);
    }
    const { datasets } = await anyone.get("/datasets");
    expect(datasets.map((d: { slug: string }) => d.slug)).toEqual(["flows", "one"]);
    expect(await refusal(anyone.api("GET", "/datasets/BAD%20SLUG"))).toBe("404 NotFound");
  });
});

describe("tokens", () => {
  test("a bad one never falls back to a visitor, or to the cookie", async () => {
    for (const authorization of [
      "Bearer igloo_nope",
      "Bearer",
      "Basic abc",
      `Bearer igloo_${"a".repeat(43)}`,
    ]) {
      for (const path of [
        "/api/v1",
        "/api/v1/datasets",
        "/api/v1/datasets/flows",
        "/flows/gauges.csv",
        "/flows",
      ]) {
        const res = await owner.fetch(path, { headers: { authorization } });
        expect([path, res.status]).toEqual([path, 401]);
        expect((await res.json()).error).toBe("InvalidToken");
      }
      const mcp = await anyone.fetch("/mcp", {
        method: "POST",
        body: "{}",
        headers: { authorization },
      });
      expect(mcp.status).toBe(401);
    }
  });

  test("each scope may do its own and no more", async () => {
    const [read, write, admin] = await Promise.all(
      ["read", "write", "admin"].map((s) => tokenFor(owner, s)),
    );
    const tries: [string, string, unknown, string[]][] = [
      // who: anyone, read, write, admin
      ["GET", "/datasets/plan", undefined, ["404 NotFound", "200", "200", "200"]],
      [
        "PATCH",
        "/datasets/flows",
        { license: "CC0-1.0" },
        ["401 SignInNeeded", "403 NotAllowed", "200", "200"],
      ],
      [
        "POST",
        "/datasets",
        { slug: "BAD" },
        ["401 SignInNeeded", "403 NotAllowed", "400 InvalidRequest", "400 InvalidRequest"],
      ],
      [
        "GET",
        "/buckets/main/objects",
        undefined,
        ["401 SignInNeeded", "403 NotAllowed", "200", "200"],
      ],
      [
        "GET",
        "/buckets",
        undefined,
        ["401 SignInNeeded", "403 NotAllowed", "403 NotAllowed", "200"],
      ],
      [
        "POST",
        "/buckets/check",
        {},
        ["401 SignInNeeded", "403 NotAllowed", "403 NotAllowed", "400 InvalidRequest"],
      ],
      ["PATCH", "/", {}, ["401 SignInNeeded", "403 NotAllowed", "403 NotAllowed", "200"]],
      [
        "GET",
        "/tokens",
        undefined,
        ["401 SignInNeeded", "403 NotAllowed", "403 NotAllowed", "403 NotAllowed"],
      ],
      [
        "POST",
        "/auth/password",
        {},
        ["401 SignInNeeded", "403 NotAllowed", "403 NotAllowed", "403 NotAllowed"],
      ],
      [
        "POST",
        "/auth/device/answer",
        {},
        ["401 SignInNeeded", "403 NotAllowed", "403 NotAllowed", "403 NotAllowed"],
      ],
    ];
    for (const [method, path, body, expected] of tries) {
      const got = [];
      for (const caller of [anyone, read!, write!, admin!])
        got.push(await refusal(caller.api(method, path, body)));
      expect([method, path, ...got]).toEqual([method, path, ...expected]);
    }
    // Where the files are is for those who may write.
    expect((await read!.get("/datasets/flows")).source).toBeUndefined();
    expect((await write!.get("/datasets/flows")).source).toEqual({
      bucket: "main",
      prefix: "flows/",
    });
    expect((await write!.get("/datasets/flows")).writable).toBe(false);
  });

  test("one limited to a dataset reaches that one, whatever it is called", async () => {
    await addDataset(owner, { slug: "mine", prefix: "secret/" });
    const limited = await tokenFor(owner, "write", ["mine"]);
    expect(await refusal(limited.api("PATCH", "/datasets/mine", { title: "Mine" }))).toBe("200");
    expect(await refusal(limited.api("PATCH", "/datasets/flows", { title: "x" }))).toBe(
      "403 NotAllowed",
    );
    expect(
      await refusal(limited.api("POST", "/datasets", { slug: "new", bucket: "main", prefix: "" })),
    ).toBe("403 NotAllowed");
    expect(await refusal(limited.api("GET", "/buckets/main/objects"))).toBe("403 NotAllowed");
    const share = await owner.post<CreatedShare>("/datasets/plan/shares");
    expect(await refusal(limited.api("DELETE", `/shares/${share.share.id}`))).toBe("404 NotFound");

    await owner.api("PATCH", "/datasets/mine", { slug: "renamed" });
    expect((await limited.get("/")).you.datasets).toEqual(["renamed"]);
    // Forgotten, and the name used again for something else: the token doesn't come along.
    await owner.api("DELETE", "/datasets/renamed");
    await addDataset(owner, { slug: "renamed", prefix: "secret/" });
    expect(await refusal(limited.api("GET", "/datasets/renamed"))).toBe("404 NotFound");
    expect((await limited.get("/")).you.datasets).toEqual([]);
    expect(await refusal(limited.api("GET", "/buckets/main/objects"))).toBe("403 NotAllowed");
    await owner.api("DELETE", "/datasets/renamed");
  });

  test("are shown once, end when they say, and can be revoked", async () => {
    const { token, secret } = await owner.post("/tokens", { name: "ci", scope: "read" });
    expect(secret).toMatch(/^igloo_[\w-]{43}$/);
    const listed = await owner.get<{ tokens: Token[] }>("/tokens");
    expect(JSON.stringify(listed)).not.toContain(secret);
    const ci = new Caller(inst.url, secret);
    expect((await ci.get("/")).you).toEqual({
      kind: "token",
      name: "ci",
      scope: "read",
      datasets: ["*"],
    });
    expect(
      (await owner.get<{ tokens: Token[] }>("/tokens")).tokens.find((t) => t.id === token.id)!
        .lastUsedAt,
    ).toBeString();
    expect((await owner.api("DELETE", `/tokens/${token.id}`)).status).toBe(204);
    expect(await refusal(ci.api("GET", "/"))).toBe("401 InvalidToken");
    expect(await refusal(owner.api("DELETE", `/tokens/${token.id}`))).toBe("404 NotFound");

    const past = { name: "x", scope: "read", expiresAt: "2020-01-01T00:00:00Z" };
    expect(await refusal(owner.api("POST", "/tokens", past))).toBe("400 InvalidRequest");
    const soon = { name: "x", scope: "read", expiresAt: new Date(Date.now() + 150).toISOString() };
    const brief = new Caller(inst.url, (await owner.post("/tokens", soon)).secret);
    await brief.get("/");
    await Bun.sleep(200);
    expect(await refusal(brief.api("GET", "/"))).toBe("401 InvalidToken");
    expect(
      await refusal(
        owner.api("POST", "/tokens", { name: "x", scope: "admin", datasets: ["flows"] }),
      ),
    ).toBe("400 InvalidRequest");
    expect(
      await refusal(
        owner.api("POST", "/tokens", { name: "x", scope: "read", datasets: ["nosuch"] }),
      ),
    ).toBe("400 InvalidRequest");
  });
});

describe("files", () => {
  const text =
    'site,name,opened,elevation\nelk-creek,"Elk Creek, upper",1987-06-01,2104.5\nfox-river,Fox River,1990-10-12,\ngull-lake,"The ""old"" Gull Lake gauge",2001-04-30,1811\n';

  test("a link for tools, straight to the bucket", async () => {
    const res = await anyone.fetch("/flows/gauges.csv");
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const link = new URL(res.headers.get("location")!);
    expect(link.origin).not.toBe(inst.url);
    expect(link.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(await (await fetch(link)).text()).toBe(text);
  });

  test("a token never travels on to the bucket", async () => {
    const { secret } = (await owner.api("POST", "/tokens", { name: "duckdb", scope: "read" })).body;
    const headers = { authorization: `Bearer ${secret}` };
    const streamed = await anyone.fetch("/flows/gauges.csv", { headers });
    expect(streamed.status).toBe(200);
    expect(await streamed.text()).toBe(text);
    const link = await anyone.fetch("/flows/gauges.csv?redirect=1", { headers });
    expect(link.status).toBe(302);
  });

  test("HEAD is answered here", async () => {
    const res = await anyone.fetch("/flows/gauges.csv", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(text.length));
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    for (const name of ["etag", "last-modified", "content-type"])
      expect(res.headers.get(name)).toBeString();
    expect((await anyone.fetch("/flows/nope.csv", { method: "HEAD" })).status).toBe(404);
  });

  test("bytes for scripts in a browser, never to be shown as a page", async () => {
    for (const headers of [{ origin: "https://other.example.com" }, { "sec-fetch-mode": "cors" }]) {
      const res = await anyone.fetch("/flows/page.html", { headers: headers as never });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<script>");
      expect(res.headers.get("content-disposition")).toStartWith("attachment;");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("sandbox");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    }
    const asked = await owner.fetch("/plan/plan.csv?stream=1");
    expect([asked.status, asked.headers.get("cache-control")]).toEqual([200, "no-store"]);
    await asked.text();
    const preflight = await anyone.fetch("/plan/plan.csv", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
  });

  test.each([
    ["bytes=0-3", 206, "site", `bytes 0-3/${text.length}`],
    ["bytes=5-8", 206, "name", `bytes 5-8/${text.length}`],
    ["bytes=-5", 206, "1811\n", `bytes ${text.length - 5}-${text.length - 1}/${text.length}`],
    [
      `bytes=${text.length - 1}-`,
      206,
      "\n",
      `bytes ${text.length - 1}-${text.length - 1}/${text.length}`,
    ],
    ["bytes=-99999", 206, text, `bytes 0-${text.length - 1}/${text.length}`],
    ["bytes=0-99999", 206, text, `bytes 0-${text.length - 1}/${text.length}`],
    ["bytes=99999-", 416, "", `bytes */${text.length}`],
    ["bytes=-0", 416, "", `bytes */${text.length}`],
    ["bytes=5-2", 200, text, null],
    ["bytes=0-1,3-4", 200, text, null],
    ["lines=1-2", 200, text, null],
  ])("range %s", async (range, status, body, contentRange) => {
    const res = await anyone.fetch("/flows/gauges.csv?stream=1", { headers: { range } });
    expect([res.status, await res.text(), res.headers.get("content-range")]).toEqual([
      status,
      body,
      contentRange,
    ]);
    if (status !== 416) expect(res.headers.get("content-length")).toBe(String(body.length));
  });

  test("resuming a file that changed gets all of it", async () => {
    const etag = (await anyone.fetch("/flows/gauges.csv", { method: "HEAD" })).headers.get("etag")!;
    const ask = async (headers: Record<string, string>) => {
      const res = await anyone.fetch("/flows/gauges.csv?stream=1", { headers });
      return [res.status, (await res.text()).length];
    };
    expect(await ask({ range: "bytes=0-3", "if-range": etag })).toEqual([206, 4]);
    expect(await ask({ range: "bytes=0-3", "if-range": '"other"' })).toEqual([200, text.length]);
    expect(await ask({ range: "bytes=99999-", "if-range": '"other"' })).toEqual([200, text.length]);
    expect(await ask({ "if-none-match": etag })).toEqual([304, 0]);
  });

  test("odd names, and no way out of the dataset", async () => {
    const odd = "odd/sp ace+&#?%ü.csv";
    const at = odd.split("/").map(encodeURIComponent).join("/");
    expect(await (await anyone.fetch(`/flows/${at}?stream=1`)).text()).toBe("a\n1\n");
    expect(
      await (await fetch((await anyone.fetch(`/flows/${at}`)).headers.get("location")!)).text(),
    ).toBe("a\n1\n");
    for (const path of [
      "/flows/..%2Fsecret%2Fplan.csv",
      "/flows/%2e%2e%2fsecret/plan.csv",
      "/flows/2026/..%2F..%2Fsecret/plan.csv",
      "/flows/..%5Csecret%5Cplan.csv",
      "/flows/%2Fsecret/plan.csv",
      "/flows//gauges.csv",
      "/flows/%E0%A4%A.csv",
      "/flows/%00",
      "/one/2026%2Fmay.parquet",
      "/one/README.md",
    ]) {
      const res = await anyone.fetch(path);
      expect([path, res.status]).toEqual([path, 404]);
      await res.text();
    }
    expect(await refusal(anyone.api("GET", "/datasets/flows/files?folder=../secret/"))).toBe(
      "400 InvalidRequest",
    );
    expect(
      await refusal(anyone.api("GET", "/datasets/flows/preview?path=../secret/plan.csv")),
    ).toBe("404 NotFound");
    // A folder's name is a prefix up to its slash: flows2/ isn't in flows/.
    const { files } = await anyone.get<FileList>("/datasets/flows/files");
    expect(files.some((file) => file.path.includes("x.csv"))).toBe(false);
  });

  test("a dataset of one file has that file and no other", async () => {
    expect((await anyone.get<FileList>("/datasets/one/files")).files.map((f) => f.path)).toEqual([
      "gauges.csv",
    ]);
    expect(await (await anyone.fetch("/one/gauges.csv?stream=1")).text()).toBe(text);
    expect((await anyone.get<DatasetDetail>("/datasets/one")).stats).toMatchObject({
      files: 1,
      formats: ["csv"],
    });
    expect((await anyone.get<DatasetDetail>("/datasets/one")).readme).toBeUndefined();
  });

  test("a file can only be read here", async () => {
    for (const method of ["PUT", "DELETE", "POST"]) {
      expect((await owner.fetch("/flows/gauges.csv", { method })).status).toBe(405);
    }
  });

  test("a visitor who leaves takes the bucket's connection along", async () => {
    let open = 0;
    const slow = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch(req) {
        open++;
        req.signal.addEventListener("abort", () => open--);
        return new Response(
          new ReadableStream({
            async pull(controller) {
              await Bun.sleep(5);
              controller.enqueue(new Uint8Array(1000));
            },
          }),
        );
      },
    });
    const other = await startInstance({
      ...bucket.env,
      IGLOO_S3_ENDPOINT: `http://127.0.0.1:${slow.port}`,
    });
    const visitor = await signIn(other.url);
    // Not through the API: this bucket can't be listed or asked for a file's size.
    await other.instance.db
      .prepare(
        "INSERT INTO datasets (slug, bucket, prefix, created_at, updated_at, counted_at) VALUES ('d', 'default', '', '', '', '2999-01-01')",
      )
      .run();
    open = 0;
    const abort = new AbortController();
    const requests = await Promise.all(
      Array.from({ length: 5 }, () => visitor.fetch("/d/x?stream=1", { signal: abort.signal })),
    );
    await Promise.all(requests.map((res) => res.body!.getReader().read()));
    expect(open).toBeGreaterThanOrEqual(5);
    const during = open;
    abort.abort();
    for (let i = 0; i < 100 && open > during - 5; i++) await Bun.sleep(20);
    expect(open).toBe(during - 5);
    expect((await visitor.fetch("/healthz")).status).toBe(200);
    await slow.stop(true);
    await other.remove();
  });
});

describe("share links", () => {
  test("give a private dataset to whoever has one", async () => {
    const { share, url } = await owner.post<CreatedShare>("/datasets/plan/shares", {
      name: "For Sam",
    });
    expect(Date.parse(share.expiresAt) - Date.parse(share.createdAt)).toBe(7 * 86_400_000);
    const at = new URL(url);
    expect(at.origin).toBe(inst.url);
    const secret = at.pathname.split("/").pop()!;
    const page = await anyone.fetch(at.pathname);
    expect([page.status, page.headers.get("referrer-policy")]).toEqual([200, "same-origin"]);
    expect(await page.text()).not.toContain("plan");
    const file = await anyone.fetch(`${at.pathname}/plan.csv?stream=1`);
    expect([await file.text(), file.headers.get("cache-control")]).toEqual(["a\n1\n", "no-store"]);
    const detail = await anyone.get<DatasetDetail>(`/shares/${secret}`);
    expect(detail).toMatchObject({ slug: "plan", stats: { files: 1 } });
    expect(detail.source).toBeUndefined();
    expect((await anyone.get(`/shares/${secret}/files`)).files).toHaveLength(1);
    expect((await anyone.get(`/shares/${secret}/preview?path=plan.csv`)).rows).toEqual([["1"]]);

    const { shares } = await owner.get("/datasets/plan/shares");
    expect(shares.find((s: { id: string }) => s.id === share.id)).toMatchObject({
      name: "For Sam",
      lastUsedAt: expect.any(String),
    });
    expect(JSON.stringify(shares)).not.toContain(secret);
    // Knowing its ID isn't having the link.
    expect(await refusal(anyone.api("GET", `/shares/${share.id}`))).toBe("404 NotFound");
    expect((await owner.api("DELETE", `/shares/${share.id}`)).status).toBe(204);
    expect((await anyone.fetch(at.pathname)).status).toBe(404);
    expect((await anyone.fetch(`${at.pathname}/plan.csv`)).status).toBe(404);
    expect(await refusal(anyone.api("GET", `/shares/${secret}/files`))).toBe("404 NotFound");
  });

  test("of one file give nothing else, not even that there is more", async () => {
    const { url } = await owner.post<CreatedShare>("/datasets/flows/shares", {
      path: "2026/may.parquet",
      days: 1,
    });
    const { pathname } = new URL(url);
    const api = `/shares/${pathname.split("/").pop()}`;
    expect((await anyone.fetch(`${pathname}/2026/may.parquet`)).status).toBe(302);
    expect((await anyone.fetch(`${pathname}/gauges.csv`)).status).toBe(404);
    expect((await anyone.fetch(`${pathname}/README.md`)).status).toBe(404);
    const detail = await anyone.get<DatasetDetail>(api);
    expect(detail).toMatchObject({
      onlyFile: "2026/may.parquet",
      stats: { files: 1, formats: ["parquet"] },
    });
    expect(detail.readme).toBeUndefined();
    expect((await anyone.get(`${api}/files`)).files.map((f: { path: string }) => f.path)).toEqual([
      "2026/may.parquet",
    ]);
    expect(await anyone.get<object>(`${api}/files?folder=`)).toEqual({
      folders: ["2026/"],
      files: [],
    });
    expect((await anyone.get(`${api}/files?folder=2026/`)).files).toHaveLength(1);
    expect(await refusal(anyone.api("GET", `${api}/preview?path=gauges.csv`))).toBe("404 NotFound");
    expect(await refusal(owner.api("POST", "/datasets/flows/shares", { path: "nope.csv" }))).toBe(
      "404 NotFound",
    );
    expect(await refusal(owner.api("POST", "/datasets/flows/shares", { days: 366 }))).toBe(
      "400 InvalidRequest",
    );
  });

  test("stop when they expire", async () => {
    const { share, url } = await owner.post<CreatedShare>("/datasets/plan/shares");
    await inst.instance.db
      .prepare("UPDATE shares SET expires_at = '2020-01-01' WHERE id = ?")
      .bind(share.id)
      .run();
    expect((await anyone.fetch(new URL(url).pathname)).status).toBe(404);
  });
});

describe("the owner", () => {
  test("changes something only from the instance's own pages", async () => {
    const change = (origin?: string) =>
      refusal(owner.api("PATCH", "/", { name: "Maya's data" }, { origin: origin as string }));
    expect(await change("https://evil.example.com")).toBe("403 BadOrigin");
    expect(await change("null")).toBe("403 BadOrigin");
    expect(await change(inst.url)).toBe("200");
    const none = await fetch(`${inst.url}/api/v1`, {
      method: "PATCH",
      body: "{}",
      headers: { cookie: owner.cookie },
    });
    expect(none.status).toBe(403);
    // Nobody can be signed in from another site either.
    expect(
      await refusal(
        anyone.api(
          "POST",
          "/auth/login",
          { password: PASSWORD },
          { origin: "https://evil.example.com" },
        ),
      ),
    ).toBe("403 BadOrigin");
  });

  test("the cookie is out of reach of scripts and other sites", async () => {
    const res = await fetch(`${inst.url}/api/v1/auth/login`, {
      method: "POST",
      body: JSON.stringify({ password: PASSWORD }),
    });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^igloo_session=/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    const secure = await fetch(`${inst.url}/api/v1/auth/login`, {
      method: "POST",
      body: JSON.stringify({ password: PASSWORD }),
      headers: { "x-forwarded-proto": "https" },
    });
    expect(secure.headers.get("set-cookie")).toMatch(/^__Host-igloo_session=.*Secure/);
  });

  test("signs out", async () => {
    const other = await signIn(inst.url);
    const { cookie } = other;
    expect(await other.post<object>("/auth/logout")).toEqual({
      setup: false,
      signedIn: false,
      passwordFrom: "env",
    });
    other.cookie = cookie;
    expect((await other.get("/")).you).toEqual({ kind: "anyone" });
  });

  test("signs a command line in, for less than it asked", async () => {
    const start = await anyone.post<DeviceStart>("/auth/device", { client: "igloo on laptop" });
    expect(start.url).toBe(`${inst.url}/connect?code=${start.userCode}`);
    const poll = () => anyone.api("POST", "/auth/device/token", { deviceCode: start.deviceCode });
    expect(await poll()).toMatchObject({ status: 202, body: { status: "pending" } });
    expect(await refusal(anyone.api("GET", `/auth/device?code=${start.userCode}`))).toBe(
      "401 SignInNeeded",
    );
    expect(await owner.get(`/auth/device?code=${start.userCode}`)).toMatchObject({
      client: "igloo on laptop",
      scope: "admin",
    });
    const answer = await owner.api("POST", "/auth/device/answer", {
      code: start.userCode,
      allow: true,
      scope: "read",
    });
    expect(answer.status).toBe(204);
    const [first, second] = await Promise.all([poll(), poll()]);
    const [good, late] = first.status === 200 ? [first, second] : [second, first];
    expect(good.body.info.you).toEqual({
      kind: "token",
      name: "igloo on laptop",
      scope: "read",
      datasets: ["*"],
    });
    expect(late.status).toBe(410);
    expect((await new Caller(inst.url, good.body.token).get("/")).you.scope).toBe("read");
  });
});

test("nothing secret is in the database", async () => {
  const { url } = await owner.post<CreatedShare>("/datasets/plan/shares");
  const { token } = await tokenFor(owner, "read");
  await inst.instance.db.prepare("PRAGMA wal_checkpoint").all();
  const stored = readdirSync(inst.dataDir)
    .filter((name) => name.startsWith("igloo.db"))
    .map((name) => readFileSync(join(inst.dataDir, name), "latin1"))
    .join("");
  expect(stored).toContain("River flows");
  for (const secret of [
    bucket.connection.secretAccessKey,
    bucket.connection.accessKeyId,
    PASSWORD,
    token!,
    owner.cookie.split("=")[1]!,
    url.split("/").pop()!,
  ]) {
    expect(stored).not.toContain(secret);
  }
});
