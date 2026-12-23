/** The built pages, served by the site itself. Skipped until `bun run build:pages` has run. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { NSID } from "@igloo/lexicon";
import { createWebSession, webSessionCookie } from "@igloo/platform";
import { loadPages, pagesDirectory } from "./pages.ts";
import { ADMIN, ALICE, BOB, instanceRecord, testSite, type TestSite } from "./test/network.ts";

const built = existsSync(join(pagesDirectory(), "entry.js"));
const EVIL = "<script>alert(1)</script><img src=x onerror=alert(1)>";

describe.skipIf(!built)("pages", () => {
  let t: TestSite;
  let admin: string;
  let alice: string;
  const session = async (did: string) =>
    `${webSessionCookie("https://site.test")}=${await createWebSession(t.db, did)}`;

  beforeAll(async () => {
    t = await testSite({}, { pages: await loadPages() });
    const { net, site } = t;
    net.addAccount(ALICE, "alice.test");
    net.addAccount(BOB, "bob.test");
    net.put(ALICE, NSID.instance, "data.alice.test", instanceRecord());
    net.publish(ALICE, "usbr", {
      title: `Storage ${EVIL}`,
      description: EVIL,
      readme: `# Hello\n\n${EVIL}\n\n![pixel](https://tracker.test/p.png)`,
      tags: ["water"],
    });
    net.publish(BOB, "waiting", { title: "Waiting" });
    await site.moderation.approve(ADMIN, ALICE);
    await site.start();
    await site.jobs.idle();
    admin = await session(ADMIN);
    alice = await session(ALICE);
  });
  afterAll(() => t.dispose());

  const page = async (path: string, cookie = "") => {
    const response = await t.get(path, { headers: { cookie } });
    return { status: response.status, headers: response.headers, html: await response.text() };
  };
  const submit = (path: string, form: Record<string, string>, cookie = "", from?: string) =>
    t.get(path, {
      method: "POST",
      headers: {
        origin: from ?? "https://site.test",
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      },
      body: new URLSearchParams(form).toString(),
    });

  test("every public page renders, and shows only approved publishers", async () => {
    for (const path of [
      "/",
      "/search?q=storage",
      "/search?column=site&type=DOUBLE",
      "/d/alice.test/usbr",
      `/d/${ALICE}/usbr?tab=files`,
      "/d/alice.test/usbr?tab=query",
      "/d/alice.test/usbr?tab=columns",
      "/d/alice.test/usbr?tab=versions",
      "/d/alice.test/usbr?tab=locations",
      "/o/alice.test",
      "/instances",
      "/deploy",
      "/policy",
      "/login",
      `/report?did=${ALICE}&dataset=usbr`,
    ]) {
      const { status, html, headers } = await page(path);
      expect({ path, status }).toEqual({ path, status: 200 });
      expect(headers.get("cache-control")).toContain("no-store");
      expect(html).not.toContain("waiting");
      // Records are text: no tag from one survives, and no image is loaded.
      expect(html).not.toContain("<script>alert");
      expect(html).not.toContain("<img src=x");
      expect(html).not.toMatch(/<img[^>]+tracker/);
    }
    expect((await page("/d/bob.test/waiting")).status).toBe(404);
    expect((await page("/o/bob.test")).status).toBe(404);
    expect((await page("/nope")).status).toBe(404);
    expect((await page(`/report?did=${BOB}`)).status).toBe(404);
  });

  test("a dataset page has its snippets, pinned name and report link", async () => {
    const { html } = await page("/d/alice.test/usbr");
    expect(html).toContain('igloo.load("alice.test/usbr")');
    expect(html).toContain("igloo get alice.test/usbr");
    expect(html).toContain(`${ALICE}/usbr@sha256:`);
    expect(html).toContain("/report?did=");
  });

  test("a README made to be slow to parse can't hold up the site", async () => {
    const { net, site } = t;
    for (const [slug, readme] of Object.entries({
      slow: "[a](".repeat(12_000),
      deep: `${"> ".repeat(24_000)}a`,
    })) {
      net.publish(ALICE, slug, { readme });
      await site.jobs.add("repo", ALICE, ALICE);
      await site.jobs.idle();
      const start = performance.now();
      const { status, html } = await page(`/d/alice.test/${slug}`);
      expect(status).toBe(200);
      expect(html).toContain(slug === "slow" ? "[a](" : "> > ");
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  test("the policy allows images only from here and the avatar CDN", async () => {
    const policy = (await page("/")).headers.get("content-security-policy")!;
    expect(policy).toContain("img-src 'self' data: https://cdn.bsky.app;");
    expect(policy).toMatch(/script-src [^;]*'nonce-/);
    expect(policy).not.toMatch(/script-src [^;]*'unsafe-(inline|eval)'/);
  });

  test("static files come from the build and nowhere else", async () => {
    const { html } = await page("/");
    const asset = /\/_app\/immutable\/[^"]+\.(?:js|css)/.exec(html)![0];
    const response = await t.get(asset);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("immutable");
    for (const path of ["/_app/../entry.js", "/_app/%2e%2e/entry.js", "/_app/..%2fentry.js"]) {
      expect((await t.get(path)).status).toBe(404);
    }
  });

  test("admin pages, their data and their forms are for admins", async () => {
    expect((await page("/admin")).status).toBe(303);
    expect((await page("/admin", alice)).status).toBe(404);
    expect((await page("/admin/__data.json", alice)).html).not.toContain("waiting");
    const form = { did: BOB };
    expect((await submit("/admin?/approve", form, alice)).status).toBe(404);
    expect((await submit("/admin?/approve", form, admin, "https://evil.test")).status).toBe(403);
    expect(await t.site.moderation.state(BOB)).toBe("pending");

    for (const tab of ["publishers", "reports", "hidden", "log", "system"]) {
      expect((await page(`/admin?tab=${tab}`, admin)).status).toBe(200);
    }
    const review = await page(`/admin?did=${BOB}`, admin);
    expect(review.html).toContain("Waiting");
    expect((await submit("/admin?/block", form, admin)).status).toBe(400);
    expect((await submit("/admin?/approve", form, admin)).status).toBe(200);
    expect((await page("/d/bob.test/waiting")).status).toBe(200);
    const hide = { did: BOB, slug: "waiting", reason: "test" };
    expect((await submit("/admin?/hide", hide, admin)).status).toBe(200);
    expect((await page("/d/bob.test/waiting")).status).toBe(404);
  });

  test("a report is stored, and the form is rate limited", async () => {
    const path = `/report?did=${ALICE}&dataset=usbr`;
    const { html } = await page(path);
    expect(html).toContain("reports@site.test");
    expect((await submit(path, { reason: "nonsense" })).status).toBe(400);
    const statuses = [];
    for (let i = 0; i < 7; i++) {
      statuses.push((await submit(path, { reason: "Copyright", details: "mine" })).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.at(-1)).toBe(429);
    expect(await t.site.moderation.openReports()).toHaveLength(5);
  });

  test("owners can see where their own listing stands", async () => {
    expect((await page("/account")).status).toBe(303);
    expect((await page("/account", alice)).html).toContain("Your datasets are listed");
  });

  test("sign-in refuses other origins, and anything but a handle", async () => {
    const other = await submit("/login", { handle: "a.test" }, "", "https://evil.test");
    expect(other.status).toBe(403);
    const url = await submit("/login", { handle: "https://127.0.0.1/" });
    expect(url.headers.get("location")).toContain("error=handle");
    expect((await t.get("/oauth/client-metadata.json")).status).toBe(200);
    expect(await (await t.get("/oauth/client-metadata.json")).json()).toMatchObject({
      client_id: "https://site.test/oauth/client-metadata.json",
      scope: "atproto",
    });
  });
});
