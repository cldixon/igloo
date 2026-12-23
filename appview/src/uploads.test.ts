/** The main site has no uploads (IGL-45). These tests are what says so. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadPages, pagesDirectory } from "./pages.ts";
import { createWebSession, webSessionCookie } from "@igloo/platform";
import { MAX_BODY_BYTES } from "./site.ts";
import { ADMIN, testSettings, testSite, type TestSite } from "./test/network.ts";

const built = existsSync(join(pagesDirectory(), "entry.js"));
let t: TestSite;
let cookie: string;
beforeAll(async () => {
  t = await testSite({}, built ? { pages: await loadPages() } : {});
  cookie = `${webSessionCookie("https://site.test")}=${await createWebSession(t.db, ADMIN)}`;
});
afterAll(() => t.dispose());

const fill = (path: string) =>
  path
    .replace(/:\w+(\{[^}]*\})?/g, "x")
    .replace(/\[+\w+\]+/g, "x")
    .replace(/\*/g, "x");

function everyPath(): string[] {
  const paths = t.site.api.routes.map((route) => fill(route.path));
  // SvelteKit's routes are its folders; pages.test.ts checks the build serves them.
  const routes = new Bun.Glob("**/+page.svelte").scanSync(
    join(import.meta.dir, "../web/src/routes"),
  );
  for (const file of routes) paths.push(fill(`/${file.replace(/\/?\+page\.svelte$/, "")}`));
  return [...new Set(paths)];
}

test("no route, even for an admin, accepts a file", async () => {
  const paths = everyPath();
  expect(paths).toContain("/mcp");
  expect(paths).toContain("/report");
  expect(paths).toContain("/admin");
  for (const path of [...paths, "/igloo/v1/uploads", "/igloo/v1/publish", "/api/upload"]) {
    const form = new FormData();
    form.set("file", new File(["a,b\n1,2"], "data.csv"));
    const headers = { origin: "https://site.test", cookie };
    const multipart = await t.get(path, { method: "POST", body: form, headers });
    expect({ path, status: multipart.status }).toEqual({ path, status: 415 });
    const raw = await t.get(path, {
      method: "POST",
      body: "a,b",
      headers: { ...headers, "content-type": "application/octet-stream" },
    });
    expect({ path, status: raw.status }).toEqual({ path, status: 415 });
    for (const method of ["PUT", "PATCH"]) {
      const status = (await t.get(path, { method, body: "a,b", headers })).status;
      expect({ path, method, status }).toEqual({ path, method, status: 405 });
    }
    const large = await t.get(path, {
      method: "POST",
      body: "x".repeat(MAX_BODY_BYTES + 1),
      headers: {
        ...headers,
        "content-type": "application/json",
        "content-length": String(MAX_BODY_BYTES + 1),
      },
    });
    expect({ path, status: large.status }).toEqual({ path, status: 413 });
  }
});

test("only these routes take a body at all", () => {
  const writing = t.site.api.routes
    .filter((r) => !["GET", "HEAD", "ALL"].includes(r.method))
    .map((r) => `${r.method} ${r.path}`);
  expect([...new Set(writing)].sort()).toEqual([
    "DELETE /mcp",
    "POST /login",
    "POST /logout",
    "POST /mcp",
    "POST /xrpc/dev.cldixon.igloo.notifyRecord",
  ]);
});

test("the settings have nowhere to put a file", () => {
  const settings = testSettings({
    IGLOO_S3_BUCKET: "bucket",
    IGLOO_S3_ENDPOINT: "https://s3.test",
    IGLOO_UPLOADS: "on",
  });
  expect(JSON.stringify(settings)).not.toMatch(/s3|bucket|upload/i);
  const { dependencies } = JSON.parse(
    readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
  ) as { dependencies: Record<string, string> };
  expect(Object.keys(dependencies)).not.toContain("@igloo/storage");
  expect(Object.keys(dependencies)).not.toContain("@igloo/spaces");
});
