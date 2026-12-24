/**
 * The console in a real browser, against a real server, bucket and accounts.
 *
 *   bun run --cwd instance build && bun run --cwd instance/web e2e
 *
 * Needs what the instance's tests need (versitygw and Node), and Playwright
 * with Chromium where `require("playwright")` finds it. Screenshots go to
 * .screenshots/ at the root of the repository, which git ignores.
 * E2E_VERBOSE=1 shows the server's log.
 */
import { parquetWriteBuffer } from "hyparquet-writer";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SETUP_CODE, startStack, type Stack } from "./stack.ts";

const { chromium } = createRequire(import.meta.url)("playwright");
type Page = any;

const SHOTS = join(import.meta.dir, "../../../.screenshots");
await mkdir(SHOTS, { recursive: true });
await writeFile(join(SHOTS, ".gitignore"), "*\n");

/** Without DuckDB's CDN the console publishes CSVs without columns, which is fine, but untested. */
const online = await fetch("https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/package.json")
  .then((r) => r.ok)
  .catch(() => false);

const passed: string[] = [];
async function step(name: string, work: () => Promise<unknown>) {
  const began = performance.now();
  try {
    await work();
  } catch (error) {
    console.error(`✕ ${name}`);
    throw error;
  }
  passed.push(name);
  console.log(`✓ ${name} (${Math.round(performance.now() - began)} ms)`);
}
function check(ok: unknown, what: string) {
  if (!ok) throw new Error(`Expected ${what}`);
}

const proxy = process.env.HTTPS_PROXY;
const browser = await chromium.launch(
  proxy ? { proxy: { server: proxy, bypass: "127.0.0.1,localhost" } } : {},
);
const files = await mkdtemp(join(tmpdir(), "igloo-e2e-files-"));

/** A page that fails the run when a script on it fails, or it asks an unexpected host. */
async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error: Error) => problems.push(`script error: ${error.message}`));
  page.on("request", (request: { url(): string }) => {
    const { protocol, hostname } = new URL(request.url());
    const known = ["127.0.0.1", "localhost", "cdn.jsdelivr.net", "extensions.duckdb.org"];
    if (protocol.startsWith("http") && !known.includes(hostname)) {
      problems.push(`asked ${hostname}`);
    }
  });
  return page;
}
const problems: string[] = [];

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};
/** The same page as on a small phone. Nothing may stick out on the side. */
async function phone(page: Page, name: string) {
  await page.setViewportSize({ width: 380, height: 800 });
  await page.waitForTimeout(150);
  await shot(page, `${name}-380`);
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  await page.setViewportSize({ width: 1200, height: 900 });
  check(wide <= 0, `${name} to fit in 380 px; it is ${wide} px too wide`);
}

async function approve(page: Page, account: Stack["network"]["owner"]) {
  await page.waitForURL(/\/oauth\/authorize/);
  await page.locator("input[type=password]").fill(account.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Authorize", exact: true }).click();
}

const publish = async (page: Page, version: number) => {
  await page.getByRole("button", { name: `Publish version ${version}`, exact: true }).click();
  await page.getByRole("dialog").waitFor();
};
const confirmPublish = async (page: Page, version: number) => {
  await page
    .getByRole("dialog")
    .getByRole("button", { name: `Publish version ${version}`, exact: true })
    .click();
  await page.getByText(`Version ${version} is published`).waitFor();
};
const measured = (page: Page, path: string) =>
  page.locator(`[data-file="${path}"][data-status=ready]${online ? "[data-measured=yes]" : ""}`);

let stack = await startStack();
try {
  const { url, network, bucket } = stack;
  const page = await newPage();
  const csv = join(files, "levels.csv");
  const parquet = join(files, "sites.parquet");
  const gzipped = join(files, "events.jsonl.gz");
  await writeFile(gzipped, Bun.gzipSync(Buffer.from('{"id":1,"ok":true}\n{"id":2,"ok":false}\n')));
  const large = join(files, "scans.bin");
  await writeFile(csv, "site,day,level\nA,2026-01-01,1.5\nA,2026-01-02,1.7\nB,2026-01-01,0.4\n");
  await writeFile(
    parquet,
    new Uint8Array(
      parquetWriteBuffer({
        columnData: [
          { name: "site", data: ["A", "B"], type: "STRING" },
          { name: "depth", data: [3.5, 7.25], type: "DOUBLE" },
        ],
      }),
    ),
  );
  // Over 64 MiB, so it goes in parts.
  await writeFile(large, new Uint8Array(70 * 1024 * 1024).fill(7));

  await step("an unclaimed instance says so", async () => {
    await page.goto(url);
    await page.getByText("This instance isn't set up yet").waitFor();
    await page.getByRole("link", { name: "Set it up" }).click();
    await page.getByRole("heading", { name: "Set up this instance" }).waitFor();
  });

  await step("a wrong setup code is explained", async () => {
    await page.getByLabel("Handle").fill(network.owner.handle);
    await page.getByLabel("Setup code").fill("wrong");
    await page.getByRole("button", { name: /Continue/ }).click();
    await page.getByRole("alert").filter({ hasText: "That setup code is not right" }).waitFor();
    await shot(page, "01-claim");
    await phone(page, "01-claim");
  });

  await step("claiming signs in and runs the self-test", async () => {
    await page.getByLabel("Setup code").fill(SETUP_CODE);
    await page.getByRole("button", { name: /Continue/ }).click();
    await approve(page, network.owner);
    await page.getByRole("heading", { name: "This instance is yours" }).waitFor();
    await page.getByText("Everything works").waitFor();
    check((await page.locator("[data-check]").count()) >= 9, "every check to be listed");
    check((await page.locator("[data-check][data-status=fail]").count()) === 0, "no failures");
    await shot(page, "02-self-test");
    await phone(page, "02-self-test");
    await page.getByRole("link", { name: "Go to your datasets" }).click();
    await page.getByText("No datasets yet").waitFor();
  });

  await step("a name is checked while it is typed", async () => {
    await page.getByRole("link", { name: "New dataset" }).click();
    await page.getByLabel("Name", { exact: true }).fill("River Levels");
    await page.getByRole("alert").filter({ hasText: "lowercase" }).waitFor();
    await page.getByLabel("Name", { exact: true }).fill("river-levels");
    await page.getByText("maya.test/river-levels").waitFor();
    await shot(page, "03-new");
    await phone(page, "03-new");
    await page.getByRole("button", { name: "Continue to files" }).click();
    await page.getByText("Drop files or a folder here").waitFor();
  });

  await step("a CSV and a Parquet file are uploaded and measured", async () => {
    await page.getByTestId("files").setInputFiles([csv, parquet, gzipped]);
    await page.locator('[data-file="sites.parquet"][data-measured=yes]').waitFor();
    await measured(page, "levels.csv").waitFor({ timeout: 60_000 });
    await measured(page, "events.jsonl.gz").waitFor({ timeout: 60_000 });
    if (online) {
      await page
        .locator('[data-file="levels.csv"]')
        .getByText("3 rows · 3 columns")
        .waitFor({ timeout: 5000 });
      await page.getByRole("button", { name: "Columns of levels.csv" }).click();
      await page.getByRole("dialog").getByText("DATE").waitFor();
      await page.keyboard.press("Escape");
    }
    await shot(page, "04-draft");
    await phone(page, "04-draft");
  });

  await step("details are edited, with a preview", async () => {
    await page.getByRole("link", { name: "Details", exact: true }).click();
    await page.getByLabel("Title").fill("River levels");
    await page.getByLabel("Description").fill("Daily levels at two sites.");
    await page.getByLabel(/^Licence/).fill("CC-BY-4.0");
    await page.getByLabel("Tags").fill("water, Not Valid!");
    await page.getByRole("alert").filter({ hasText: "can't be a tag" }).waitFor();
    await page.getByLabel("Tags").fill("water, time-series");
    await page
      .getByLabel("README")
      .fill("# Levels\n\nIn *metres*.\n\n![chart](https://tracker.example/x.png) <b>raw</b>");
    await page.getByRole("button", { name: "Preview" }).click();
    await page.getByRole("heading", { name: "Levels", exact: true }).waitFor();
    check((await page.locator(".prose img").count()) === 0, "no pictures in a README");
    check((await page.locator(".prose b").count()) === 0, "raw HTML to be shown as text");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Saved.").waitFor();
    await shot(page, "05-details");
    await phone(page, "05-details");
  });

  await step("version 1 is published", async () => {
    await publish(page, 1);
    await page.getByLabel("What changed (optional)").fill("First levels");
    await shot(page, "06-publish");
    await phone(page, "06-publish");
    await confirmPublish(page, 1);
    await shot(page, "07-published");
  });

  await step("anyone can see it", async () => {
    const visitor = await newPage();
    await visitor.goto(url);
    await visitor.getByRole("link", { name: "River levels", exact: true }).click();
    await visitor.getByRole("heading", { name: "River levels", exact: true }).waitFor();
    await visitor.getByRole("heading", { name: "Levels", exact: true }).waitFor();
    await visitor.getByText('igloo.load("maya.test/river-levels")').waitFor();
    await shot(visitor, "08-public");
    await phone(visitor, "08-public");
    await visitor.getByRole("link", { name: /^Files/ }).click();
    await visitor.getByRole("link", { name: "levels.csv" }).waitFor();
    await phone(visitor, "09-public-files");
    await visitor.getByRole("link", { name: /^Columns/ }).click();
    await visitor.getByRole("cell", { name: "depth" }).waitFor();
    await visitor.getByRole("link", { name: "Query", exact: true }).click();
    await visitor.getByText("Results here are not verified").waitFor();
    if (online) {
      const sql = visitor.getByLabel("SQL query");
      await sql.fill("SELECT sum(depth) AS total FROM sites");
      await visitor.getByRole("button", { name: "Run query" }).click();
      await visitor.getByRole("cell", { name: "10.75" }).waitFor({ timeout: 60_000 });
      await sql.fill("SELECT count(*) AS n FROM levels WHERE site = 'A'");
      await visitor.getByRole("button", { name: "Run query" }).click();
      await visitor.locator(".igloo-query-output td", { hasText: /^2$/ }).waitFor();
    }
    await shot(visitor, "10-query");
    await phone(visitor, "10-query");
    await visitor.context().close();
  });

  await step("editing the description after publishing makes no version", async () => {
    await page.getByRole("link", { name: "Details", exact: true }).click();
    await page.getByLabel("Title").fill("River levels, daily");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Saved.").waitFor();
    const { dataset, versions } = (await (
      await fetch(`${url}/igloo/v1/datasets/${network.owner.did}/river-levels`)
    ).json()) as { dataset: { title: string }; versions: unknown[] };
    check(dataset.title === "River levels, daily", "the record to have the new title");
    check(versions.length === 1, "still one version");
  });

  await step("version 2: replace, remove, rename, add in parts, and from the bucket", async () => {
    await bucket.store.put("exports/2026/a.csv", new TextEncoder().encode("x\n1\n"));
    await bucket.store.put("exports/2026/b.csv", new TextEncoder().encode("x\n2\n"));
    await page.getByRole("link", { name: "Files", exact: true }).click();
    await writeFile(csv, "site,day,level\nA,2026-01-01,1.5\nC,2026-01-02,9.9\n");
    await page.getByTestId("files").setInputFiles([csv, large]);
    await page.locator('[data-file="scans.bin"][data-status=ready]').waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Remove sites.parquet" }).click();
    await page.locator('[data-file="sites.parquet"][data-status=removed]').waitFor();
    await page.getByRole("button", { name: "Rename scans.bin" }).click();
    await page.getByLabel("Path").fill("raw/scans.bin");
    await page.getByRole("dialog").getByRole("button", { name: "Rename" }).click();
    await page.locator('[data-file="raw/scans.bin"]').waitFor();
    await page.getByRole("button", { name: "Choose files or a folder from it" }).click();
    await page.getByRole("button", { name: "exports/" }).click();
    await page.getByRole("button", { name: "2026/" }).click();
    await page.getByText("a.csv").waitFor();
    await shot(page, "11-bucket");
    await phone(page, "11-bucket");
    await page.getByRole("button", { name: "Add everything in this folder" }).click();
    await measured(page, "a.csv").waitFor();
    await measured(page, "b.csv").waitFor();
    await measured(page, "levels.csv").waitFor();
    await page.getByTestId("diff").getByText("3 added, 1 changed, 1 removed").waitFor();
    await shot(page, "12-version-2");
    await phone(page, "12-version-2");
    await publish(page, 2);
    await confirmPublish(page, 2);
    await page.getByRole("link", { name: /^Versions/ }).click();
    await page.getByRole("cell", { name: "2 (latest)" }).waitFor();
    await page.getByRole("cell", { name: "First levels" }).waitFor();
    await page.getByRole("link", { name: "1", exact: true }).click();
    await page.getByRole("cell", { name: "sites.parquet" }).waitFor();
    await shot(page, "13-versions");
    await page.getByRole("link", { name: "Locations" }).click();
    await page.locator(`[data-location="${url}"]`).waitFor();
    await shot(page, "14-locations");
  });

  await step("a mirror is listed in the record, and taken out again", async () => {
    const mirror = "https://mirror.example.org/river-levels";
    const recorded = async () => {
      const res = await fetch(`${url}/igloo/v1/datasets/${network.owner.did}/river-levels`);
      const { dataset } = (await res.json()) as { dataset: { locations: { url: string }[] } };
      return dataset.locations.map((l) => l.url);
    };
    check(
      (await page.getByRole("button", { name: `Remove ${url}` }).count()) === 0,
      "the instance's own location to stay",
    );
    await page.getByLabel("Address").fill("https://user:secret@mirror.example.org/x");
    await page.getByRole("button", { name: "Add location" }).click();
    await page.getByRole("alert").filter({ hasText: "Not added" }).waitFor();
    await shot(page, "14b-location-refused");
    await page.getByLabel("Address").fill(mirror);
    await page.getByRole("button", { name: "Add location" }).click();
    await page.locator(`[data-location="${mirror}"]`).waitFor();
    check((await recorded()).join() === [url, mirror].join(), "the record to list the mirror");
    await shot(page, "14c-mirror");
    await phone(page, "14c-mirror");
    await page.getByRole("button", { name: `Remove ${mirror}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await page.locator(`[data-location="${mirror}"]`).waitFor({ state: "detached" });
    check((await recorded()).join() === url, "the record to be as it was");
  });

  await step("too many requests, and a taken place in the bucket, are explained", async () => {
    await page.route(`${url}/api/datasets/river-levels/locations`, (route: any) =>
      route.fulfill({
        status: 429,
        headers: { "retry-after": "7" },
        json: { error: "RateLimited", message: "Too many requests. Try again in 7 s." },
      }),
    );
    await page.getByLabel("Address").fill("https://mirror.example.org/x");
    await page.getByRole("button", { name: "Add location" }).click();
    await page.getByRole("alert").filter({ hasText: "Wait 7 seconds" }).waitFor();
    await page.route(`${url}/api/datasets/river-levels/draft/uploads`, (route: any) =>
      route.fulfill({ status: 409, json: { error: "KeyTaken", message: "…" } }),
    );
    await page.getByRole("link", { name: "Files", exact: true }).click();
    await page.getByTestId("files").setInputFiles(csv);
    await page.getByRole("alert").filter({ hasText: "igloo never overwrites one" }).waitFor();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.getByRole("button", { name: "Remove levels.csv" }).click();
  });

  await step("an upload can be cancelled, and a failed one retried", async () => {
    await page.getByRole("link", { name: "Files", exact: true }).click();
    let hold = true;
    await page.route(`${bucket.env.IGLOO_S3_ENDPOINT}/**`, async (route: any) => {
      if (route.request().method() === "PUT" && hold) return route.fulfill({ status: 403 });
      return route.continue();
    });
    await writeFile(join(files, "extra.txt"), "hello");
    await page.getByTestId("files").setInputFiles(join(files, "extra.txt"));
    await page.getByRole("alert").filter({ hasText: "The bucket refused the file" }).waitFor();
    await shot(page, "15-failed-upload");
    await phone(page, "15-failed-upload");
    hold = false;
    await page.getByRole("button", { name: "Retry extra.txt" }).click();
    await page.locator('[data-file="extra.txt"][data-status=ready]').waitFor();
    // Never answered, until it is cancelled.
    await page.unrouteAll();
    await page.route(`${bucket.env.IGLOO_S3_ENDPOINT}/**`, () => {});
    await writeFile(join(files, "stuck.txt"), "never");
    await page.getByTestId("files").setInputFiles(join(files, "stuck.txt"));
    await page.locator('[data-upload="stuck.txt"]').getByText("sending").waitFor();
    await page.getByRole("button", { name: "Cancel stuck.txt" }).click();
    await page.locator('[data-upload="stuck.txt"]').waitFor({ state: "detached" });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await page.getByRole("button", { name: "Discard it" }).click();
    await page.getByText("Version 2, the latest").waitFor();
  });

  await step("a private dataset, shared with one person and taken back", async () => {
    await page.getByRole("link", { name: "Datasets", exact: true }).click();
    await page.getByRole("link", { name: "New dataset" }).click();
    await page.getByLabel("Name", { exact: true }).fill("drafts");
    await page.getByRole("radio", { name: /^Private/ }).check();
    await page.getByRole("button", { name: "Continue to files" }).click();
    await page.getByTestId("files").setInputFiles(csv);
    await measured(page, "levels.csv").waitFor();
    await publish(page, 1);
    await page.getByText("Only you and the people you add can read it").waitFor();
    await confirmPublish(page, 1);
    await page.getByRole("link", { name: "Members" }).click();
    await page.getByLabel("Add by handle").fill("nobody.test2");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Nobody was added" }).waitFor();
    await page.getByLabel("Add by handle").fill(`@${network.member.handle}`);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.locator(`[data-member="${network.member.handle}"]`).waitFor();
    await shot(page, "16-members");
    await phone(page, "16-members");
    await page.getByRole("button", { name: `Remove ${network.member.handle}` }).click();
    await page.getByRole("dialog").getByText("up to 5 minutes").waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await page.getByText("Nobody yet. Only you can read it.").waitFor();
    const visitor = await newPage();
    await visitor.goto(`${url}/d/drafts`);
    await visitor.getByText("Not found", { exact: true }).waitFor();
    await visitor.goto(url);
    await visitor.getByRole("link", { name: "River levels, daily", exact: true }).waitFor();
    check((await visitor.getByText("drafts").count()) === 0, "no private names on the front page");
    await visitor.context().close();
  });

  await step("unpublishing asks for the name, and deleting too", async () => {
    await page.getByRole("link", { name: "Manage" }).click();
    await page.getByRole("button", { name: "Unpublish…" }).click();
    const button = page.getByRole("dialog").getByRole("button", { name: "Unpublish" });
    check(await button.isDisabled(), "the button to wait for the name");
    await shot(page, "17-unpublish");
    await page.getByLabel("Type drafts to confirm").fill("drafts");
    await button.click();
    await page.getByRole("button", { name: "Delete…" }).click();
    await page.getByLabel("Type drafts to confirm").fill("drafts");
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await page.locator('[data-dataset="river-levels"]').waitFor();
    check((await page.locator("[data-dataset]").count()) === 1, "only the public one to be left");
    await shot(page, "18-datasets");
    await phone(page, "18-datasets");
  });

  await step("a token is shown once and works", async () => {
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: "Publishing tokens" }).click();
    // The General tab has a "Name" too, for as long as it is still there.
    await page.getByRole("heading", { name: "New token" }).waitFor();
    await page.getByLabel("Name", { exact: true }).fill("nightly export");
    await page.getByRole("radio", { name: "Only some" }).check();
    await page.getByRole("checkbox", { name: "river-levels" }).check();
    await shot(page, "19-new-token");
    await page.getByRole("button", { name: "Make token" }).click();
    const secret = (await page.getByTestId("secret").innerText()).trim();
    const whoami = await fetch(`${url}/igloo/v1/whoami`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    check(whoami.ok, `the token to work, not ${whoami.status}`);
    const snippet = await page.locator("pre", { hasText: "runs-on" }).innerText();
    check(snippet.includes("--as maya.test/river-levels"), "the snippet to name the dataset");
    check(!snippet.includes(secret), "no secret in the snippet");
    await shot(page, "20-token");
    await phone(page, "20-token");
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: "Publishing tokens" }).click();
    await page.locator('[data-token="nightly export"]').waitFor();
    check(!(await page.content()).includes(secret), "the secret to be gone");
    await page.getByRole("button", { name: "Revoke nightly export" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
    await page.getByText("None yet.").waitFor();
  });

  await step("settings: name, bucket without its key, rebuild, access log", async () => {
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Rebuild now" }).waitFor();
    await page.getByLabel("Name", { exact: true }).fill("Maya's data");
    await page.getByLabel("Description").fill("River measurements.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("link", { name: "Maya's data" }).waitFor();
    await page.getByRole("button", { name: "Rebuild now" }).click();
    await page.getByText(/1 dataset found/).waitFor();
    await shot(page, "21-settings");
    await phone(page, "21-settings");
    await page.getByRole("link", { name: "Storage and health" }).click();
    await page.getByRole("cell", { name: bucket.bucket, exact: true }).waitFor();
    await page.getByRole("button", { name: "Run the self-test" }).click();
    await page.getByText("Everything works").waitFor();
    const html = await page.content();
    check(!html.includes(bucket.credentials.secretAccessKey), "no secret key on the page");
    check(!html.includes(bucket.credentials.accessKeyId), "no key id on the page");
    await shot(page, "22-storage");
    await phone(page, "22-storage");
    await page.getByRole("link", { name: "Access log" }).click();
    await page
      .getByRole("cell", { name: /read the description/ })
      .first()
      .waitFor();
    await shot(page, "23-log");
    await phone(page, "23-log");
  });

  await step(
    "warnings, a new release, a failing self-test and AI drafts (made-up answers)",
    async () => {
      const change = async (path: string, edit: (body: any) => unknown) =>
        page.route(`${url}${path}`, async (route: any) => {
          const answer = await route.fetch();
          await route.fulfill({ response: answer, json: edit(await answer.json()) });
        });
      await change("/api/status", (s) => ({ ...s, account: { ...s.account, ai: true } }));
      await change("/api/instance", (i) => ({
        ...i,
        warnings: [
          { code: "signed-out", message: "…" },
          { code: "s3-egress", message: "Your files are on Amazon S3, which charges you." },
        ],
      }));
      await change("/api/instance/update", (u) => ({
        ...u,
        latest: { version: "9.9.9", url: "https://github.com/cldixon/igloo/releases" },
        updateAvailable: true,
      }));
      await change("/api/instance/self-test", () => ({
        ok: false,
        checks: [
          { name: "put", status: "pass" },
          { name: "delete", status: "skip", detail: "nothing to delete" },
          { name: "browser-uploads", status: "fail", detail: "add a CORS rule to the bucket" },
        ],
      }));
      await page.route(`${url}/api/datasets/*/ai-draft`, (route: any) =>
        route.fulfill({
          json: {
            draft: { description: "A suggestion.", tags: ["rivers"], readme: "# Suggested" },
          },
        }),
      );
      await page.goto(`${url}/admin/settings?tab=storage`);
      await page.getByText("Sign in again to publish").waitFor();
      await page.getByText("Version 9.9.9 of igloo is out").waitFor();
      await page.getByRole("button", { name: "Run the self-test" }).click();
      await page.getByText("Everything works except uploading from this page").waitFor();
      await page.getByText("Add a CORS rule to the bucket. Only uploading").waitFor();
      await page.getByText("Downloads will cost you money").waitFor();
      await shot(page, "25-warnings");
      await phone(page, "25-warnings");
      await page.goto(`${url}/admin/d/river-levels?tab=details`);
      page.once("dialog", (dialog: any) => dialog.accept());
      await page.getByRole("button", { name: "Draft with AI" }).click();
      await page.getByText("A suggestion, not saved yet").waitFor();
      check((await page.getByLabel("Tags").inputValue()) === "rivers", "the suggested tags");
      await shot(page, "26-ai-draft");
      // Leaving with unsaved changes asks first.
      let asked = false;
      page.once("dialog", (dialog: any) => ((asked = true), dialog.accept()));
      await page.getByRole("link", { name: "Files", exact: true }).click();
      await page.getByText("Next version", { exact: true }).waitFor();
      check(asked, "to be asked before losing changes");
      await page.unrouteAll({ behavior: "ignoreErrors" });
    },
  );

  await step("a read-only bucket: no forms, and why", async () => {
    await stack.restart({ IGLOO_S3_READ_ONLY: "1" });
    await page.goto(`${url}/admin`);
    await page.getByText("This instance only reads its bucket").waitFor();
    check((await page.getByRole("link", { name: "New dataset" }).count()) === 0, "no form");
    await page.getByRole("link", { name: "river-levels" }).click();
    await page.getByRole("cell", { name: "raw/scans.bin" }).waitFor();
    check((await page.getByText("Drop files").count()) === 0, "no place to drop files");
    await shot(page, "24-read-only");
    await phone(page, "24-read-only");
  });

  await step("another account can't get in, and signing out works", async () => {
    const other = await newPage();
    await other.goto(`${url}/admin`);
    await other.getByLabel("Handle").fill(network.stranger.handle);
    await other.getByRole("button", { name: /Continue/ }).click();
    await approve(other, network.stranger);
    await other.getByText("This instance belongs to another account").waitFor();
    await other.context().close();
    await page.getByRole("button", { name: "maya.test" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.getByRole("link", { name: "sign in" }).waitFor();
    await page.goto(`${url}/admin/settings`);
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
  });

  await stack.stop();
  stack = await startStack({ settings: { IGLOO_MODE: "multi", IGLOO_UPLOADS: "on" } });
  await stack.restart({ IGLOO_ADMIN_DIDS: stack.network.owner.did });
  const many = stack.url;
  const { member, owner } = stack.network;
  const guest = await newPage();
  const signIn = async (who: Page, account: typeof owner) => {
    await who.goto(`${many}/admin`);
    await who.getByLabel("Handle").fill(account.handle);
    await who.getByRole("button", { name: /Continue/ }).click();
    await approve(who, account);
    await who.getByRole("heading", { name: "Your datasets" }).waitFor();
  };

  await step("many accounts: terms and a licence before publishing", async () => {
    await signIn(guest, member);
    await guest.getByRole("link", { name: "New dataset" }).click();
    await guest.getByLabel("Name", { exact: true }).fill("guests");
    await guest.getByRole("button", { name: "Continue to files" }).click();
    await guest.getByTestId("files").setInputFiles(csv);
    await measured(guest, "levels.csv").waitFor({ timeout: 60_000 });
    await publish(guest, 1);
    await guest.getByLabel("Licence").fill("CC0-1.0");
    await guest.getByText("Public means public.").waitFor();
    const { version } = (await (await fetch(`${many}/api/terms`)).json()) as { version: string };
    await guest.getByText(`Version ${version}`).waitFor();
    await guest.getByText("no lawyer has read it").waitFor();
    await guest.getByLabel(/I accept this site's/).check();
    await shot(guest, "30-multi-publish");
    await confirmPublish(guest, 1);
    await guest.getByRole("link", { name: "public page" }).click();
    await guest.getByText('igloo.load("sam.test2/guests")').waitFor();
  });

  await step("many accounts: admins see accounts, and can hide one", async () => {
    const admin = await newPage();
    await signIn(admin, owner);
    await admin.getByRole("link", { name: "Accounts" }).click();
    const row = admin.locator(`[data-account="${member.handle}"]`);
    await row.getByText("1 dataset").waitFor();
    await row.getByRole("button", { name: "Hide" }).click();
    await admin.getByRole("button", { name: "Hide account" }).click();
    await row.getByText("hidden", { exact: true }).waitFor();
    await shot(admin, "31-accounts");
    await phone(admin, "31-accounts");
    await guest.goto(`${many}/admin`);
    await guest.getByRole("heading", { name: "Sign in" }).waitFor();
    await row.getByRole("button", { name: "Show again" }).click();
    await row.getByText("hidden", { exact: true }).waitFor({ state: "detached" });
    await admin.context().close();
  });

  await step("many accounts with uploads off: one explanation, and browsing works", async () => {
    await stack.restart({ IGLOO_UPLOADS: "off", IGLOO_ADMIN_DIDS: owner.did });
    await guest.goto(`${many}/admin`);
    await guest.getByText("Uploads to this site are switched off").waitFor();
    check((await guest.getByRole("link", { name: "New dataset" }).count()) === 0, "no form");
    await shot(guest, "32-uploads-off");
    await guest.getByRole("link", { name: "guests" }).click();
    await guest.getByRole("cell", { name: "levels.csv" }).waitFor();
    check((await guest.getByText("Drop files").count()) === 0, "no place to drop files");
    check((await guest.getByRole("button", { name: /Publish/ }).count()) === 0, "no publishing");
    await guest.goto(`${many}/admin/settings`);
    await guest.getByRole("heading", { name: "Settings" }).waitFor();
    check((await guest.getByText("Publishing tokens").count()) === 0, "no tokens");
    await guest.goto(many);
    await guest.getByRole("link", { name: "guests", exact: true }).waitFor();
  });

  check(problems.length === 0, `no trouble on the pages, but: ${problems.join("; ")}`);
  console.log(
    `\n${passed.length} steps passed${online ? "" : " (without DuckDB: its CDN is out of reach)"}`,
  );
} catch (error) {
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      console.error(`Page at the time: ${page.url()}`);
      await page.screenshot({ path: join(SHOTS, "failure.png"), fullPage: true }).catch(() => {});
    }
  }
  if (problems.length > 0) console.error(problems.join("\n"));
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  await stack.stop();
  await rm(files, { recursive: true, force: true });
}
process.exit();
