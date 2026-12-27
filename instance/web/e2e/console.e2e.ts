/**
 * The pages in a real browser, against a real server and a real S3 bucket:
 * set up, connect a bucket, add folders, publish one, query it, share another,
 * make a token, and approve a command line.
 *
 *   bun run --cwd instance build && bun run --cwd instance/web e2e
 *
 * Needs versitygw, and Playwright with Chromium where `require("playwright")`
 * finds it. Screenshots go to .screenshots/ at the root of the repository,
 * which git ignores. E2E_VERBOSE=1 shows the server's log.
 */
import { parquetWriteBuffer } from "hyparquet-writer";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startS3Server } from "../../../packages/storage/src/testing.ts";

const { chromium } = createRequire(import.meta.url)("playwright");
type Page = any;

const ROOT = join(import.meta.dir, "../../..");
const SHOTS = join(ROOT, ".screenshots");
const SETUP_CODE = "setup-code-for-e2e";
const PASSWORD = "correct horse battery";

const steps: string[] = [];
/** Whatever went wrong on a page without stopping the run. */
const problems: string[] = [];

async function step(name: string, work: () => Promise<unknown>) {
  const began = performance.now();
  try {
    await work();
  } catch (error) {
    console.error(`✕ ${name}`);
    throw error;
  }
  steps.push(name);
  console.log(`✓ ${name} (${Math.round(performance.now() - began)} ms)`);
}
function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`Expected ${what}`);
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** Queries need DuckDB from its CDN. Without it that step only checks what the page says. */
const online = await fetch("https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/package.json")
  .then((r) => r.ok)
  .catch(() => false);

await mkdir(SHOTS, { recursive: true });
await writeFile(join(SHOTS, ".gitignore"), "*\n");

const url = `http://127.0.0.1:${await freePort()}`;
const data = await mkdtemp(join(tmpdir(), "igloo-e2e-"));
const s3 = await startS3Server({ corsAllowOrigin: url });
const server = spawn("bun", [join(ROOT, "instance/src/server.ts")], {
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PORT: new URL(url).port,
    IGLOO_PUBLIC_URL: url,
    IGLOO_DATA_DIR: data,
    IGLOO_SECRET: "a secret for the e2e run, long enough",
    IGLOO_SETUP_CODE: SETUP_CODE,
  },
  stdio: process.env.E2E_VERBOSE ? "inherit" : ["ignore", "ignore", "inherit"],
});
const proxy = process.env.HTTPS_PROXY;
const browser = await chromium.launch(
  proxy ? { proxy: { server: proxy, bypass: "127.0.0.1,localhost" } } : {},
);

/** A page that fails the run when a script on it fails, or it asks an unexpected host. */
async function newPage(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error: Error) => problems.push(`script error: ${error.message}`));
  page.on("request", (request: { url(): string }) => {
    const { protocol, hostname } = new URL(request.url());
    const known = ["127.0.0.1", "cdn.jsdelivr.net", "extensions.duckdb.org"];
    if (protocol.startsWith("http") && !known.includes(hostname)) {
      problems.push(`asked ${hostname}`);
    }
  });
  return page;
}

/** A picture at both widths. Nothing may stick out on the side. */
async function shot(page: Page, name: string) {
  for (const [suffix, width, height] of [
    ["", 1280, 860],
    ["-phone", 380, 800],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(SHOTS, `${name}${suffix}.png`), fullPage: true });
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    check(over <= 0, `${name} to fit in ${width} px; it is ${over} px too wide`);
  }
  await page.setViewportSize({ width: 1280, height: 860 });
}
const press = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();
const folder = (page: Page, prefix: string) => page.locator(`[data-folder="${prefix}"]`);

try {
  await step("the server starts", async () => {
    for (let tries = 0; ; tries++) {
      if (
        await fetch(`${url}/healthz`).then(
          (r) => r.ok,
          () => false,
        )
      )
        return;
      check(tries < 100 && server.exitCode === null, "the server to answer");
      await Bun.sleep(100);
    }
  });

  const bucket = await s3.createBucket("field-data");
  const stations = ["Portland", "Bar Harbor", "Eastport"];
  await bucket.put({
    "tides/README.md":
      "# Tides\n\nWater levels from **three** stations. <script>alert(1)</script>\n",
    "tides/levels.parquet": new Uint8Array(
      parquetWriteBuffer({
        columnData: [
          { name: "station", data: stations },
          { name: "level", data: [2.5, 3.25, 5.75], type: "DOUBLE" },
        ],
      }),
    ),
    "tides/2026/may.csv": "station,level\nPortland,2.5\n",
    "birds/eiders.csv": "day,count\n2026-05-01,14\n2026-05-02,17\n",
    "private/notes.txt": "not a dataset",
  });
  const before = await bucket.contents();
  const { accessKeyId, secretAccessKey } = bucket.connection;

  const page = await newPage();
  const visitor = await newPage();

  await step("a new instance sends its owner to setup", async () => {
    await page.goto(url);
    await page.getByRole("link", { name: "Set it up" }).click();
    await page.waitForURL(`${url}/setup`);
    await page.locator("[name=code]").fill(SETUP_CODE);
    await page.locator("[name=password]").fill(PASSWORD);
    await shot(page, "setup");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/admin/);
  });

  await step("a wrong secret is explained beside its step", async () => {
    await page.goto(`${url}/admin`);
    await page.getByRole("link", { name: "Connect a bucket" }).click();
    await page.locator("[name=paste]").waitFor();
    await page.evaluate(
      (text: string) => navigator.clipboard.writeText(text),
      [
        `S3_ENDPOINT=${s3.endpoint}`,
        `AWS_ACCESS_KEY_ID=${accessKeyId}`,
        `AWS_SECRET_ACCESS_KEY="${secretAccessKey}"`,
        `S3_BUCKET=${bucket.bucket}`,
      ].join("\n"),
    );
    await page.locator("[name=paste]").focus();
    await page.keyboard.press("ControlOrMeta+V");
    await page.getByText("Found the key").waitFor();
    check(
      (await page.locator("[name=secretAccessKey]").inputValue()) === secretAccessKey,
      "the pasted secret in its field",
    );
    await page.locator("[name=secretAccessKey]").fill("wrong");
    await press(page, "Check and connect");
    await page.locator("[data-status=fail]").waitFor();
    await shot(page, "connect-failed");
  });

  await step("a bucket connects and its folders are offered", async () => {
    await page.locator("[name=secretAccessKey]").fill(secretAccessKey);
    await press(page, "Check and connect");
    await folder(page, "tides/").waitFor();
    await folder(page, "tides/").getByRole("checkbox").check();
    await folder(page, "birds/").getByRole("checkbox").check();
    await folder(page, "tides/").getByRole("textbox").fill("tide-levels");
    await shot(page, "connect-folders");
    await press(page, "Add 2 datasets");
    await page.getByText("2 datasets added").waitFor();
    check(!page.url().includes(secretAccessKey), "no secret in the address");
    const kept = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    check(!kept.includes(secretAccessKey), "no secret kept in the browser");
    check(
      JSON.stringify(await bucket.contents()) === JSON.stringify(before),
      "nothing in the bucket to have changed",
    );
  });

  await step("a second bucket connects with only an address and a key", async () => {
    const second = await s3.createBucket("weather");
    await second.put({ "rain/2026.csv": "day,mm\n2026-05-01,4\n" });
    await press(page, "Connect another bucket");
    await shot(page, "connect-choose");
    await page.getByText("Any S3-compatible storage").click();
    await page.locator("[name=endpoint]").fill(`${s3.endpoint}/${second.bucket}`);
    await page.locator("[name=accessKeyId]").fill(second.connection.accessKeyId);
    await page.locator("[name=secretAccessKey]").fill(second.connection.secretAccessKey);
    await page.getByText("Name it, or use only one folder").click();
    await page.locator("[name=name]").fill("rain-gauges");
    await shot(page, "connect-generic");
    await press(page, "Check and connect");
    await folder(page, "rain/").waitFor();

    await page.goto(`${url}/admin/buckets/rain-gauges?tab=connection`);
    await page.getByText("secretAccessKey: ${RAIN_GAUGES_SECRET_ACCESS_KEY}").waitFor();
    await shot(page, "bucket-connection");
    await press(page, "Rename it");
    const dialog = page.getByRole("dialog");
    await dialog.locator("[name=name]").fill("rain");
    await dialog.getByRole("button", { name: "Rename it" }).click();
    await page.getByRole("heading", { name: "rain", level: 1, exact: true }).waitFor();
    await page.goto(`${url}/admin/buckets`);
    await page.locator("[data-bucket=rain]").waitFor();
    await page.locator("[data-bucket=field-data]").waitFor();
    await shot(page, "buckets");
  });

  await step("a dataset is private until its owner says otherwise", async () => {
    await visitor.goto(`${url}/tide-levels`);
    await visitor.getByRole("heading", { name: "Not found" }).waitFor();

    await page.goto(`${url}/admin/d/tide-levels`);
    await page.locator("[name=title]").fill("Tide levels");
    await press(page, "Save changes");
    await page.getByRole("heading", { name: "Tide levels", level: 1 }).waitFor();
    await page.getByRole("link", { name: "Sharing" }).click();
    await press(page, "Make it public");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Make it public" }).click();
    await page.getByRole("button", { name: "Make it private" }).waitFor();

    await visitor.goto(url);
    await visitor.locator("[data-dataset=tide-levels]").waitFor();
    check(
      (await visitor.locator("[data-dataset=birds]").count()) === 0,
      "the private dataset not to be listed",
    );
    await shot(visitor, "front");
  });

  await step("the public page shows the README, files and first rows", async () => {
    await visitor.getByRole("link", { name: "Tide levels", exact: true }).click();
    await visitor.getByText("Water levels from three stations").waitFor();
    check((await visitor.locator("main script").count()) === 0, "a README's HTML to stay text");
    await shot(visitor, "dataset");
    await visitor.getByRole("navigation", { name: "Dataset" }).getByText("Files").click();
    await visitor.getByRole("link", { name: "2026/", exact: true }).click();
    await visitor.waitForURL(`${url}/tide-levels/2026/`);
    await visitor.getByRole("link", { name: "may.csv", exact: true }).waitFor();
    await visitor.goto(`${url}/tide-levels?tab=preview&file=levels.parquet`);
    await visitor.getByRole("cell", { name: "Bar Harbor" }).waitFor();
    await shot(visitor, "preview");
  });

  await step(
    online ? "a query runs in the browser" : "a query explains it is offline",
    async () => {
      await visitor.goto(`${url}/tide-levels?tab=query`);
      await visitor
        .getByLabel("SQL query")
        .fill('SELECT station, level * 2 AS doubled FROM "levels" WHERE level > 5');
      await press(visitor, "Run query");
      if (online) {
        await visitor.getByRole("cell", { name: "11.5" }).waitFor({ timeout: 60_000 });
      } else {
        await visitor.getByText("DuckDB couldn't be loaded").waitFor({ timeout: 60_000 });
      }
      await shot(visitor, "query");
    },
  );

  await step("a share link opens a private dataset, until it is revoked", async () => {
    await page.goto(`${url}/admin/d/birds?tab=sharing`);
    await page.getByLabel("Who is it for?").fill("Sam at the lab");
    await press(page, "Make a link");
    const link = /https?:\S+\/s\/[\w-]+/.exec(await page.getByTestId("share").innerText())?.[0];
    check(link?.startsWith(`${url}/s/`), "a share link on this instance");
    await visitor.goto(link);
    await visitor.getByText("Someone shared this with you").waitFor();
    await visitor.getByRole("link", { name: "eiders.csv", exact: true }).waitFor();
    await shot(visitor, "share");
    const file = await visitor.request.get(`${link}/eiders.csv`);
    check((await file.text()).includes("2026-05-02,17"), "the shared file to download");

    await page.getByRole("button", { name: /^Revoke/ }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /Revoke/ })
      .click();
    await page.locator("[data-share]").waitFor({ state: "detached" });
    await visitor.goto(link);
    await visitor.getByRole("heading", { name: "Not found" }).waitFor();
  });

  await step("a token works for what it may do, and no more", async () => {
    await page.goto(`${url}/admin/tokens`);
    await page.locator("[name=token-name]").fill("Dashboards");
    await page.getByLabel("Only these").check();
    await page.getByLabel("birds").check();
    await press(page, "Make a token");
    const token = /igloo_[\w-]{43}/.exec(await page.getByTestId("secret").innerText())?.[0];
    check(token, "a token to copy");
    const ask = (method: string) =>
      fetch(`${url}/api/v1/datasets/birds`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
    check((await ask("GET")).status === 200, "the token to read its dataset");
    check((await ask("DELETE")).status === 403, "a token for reading not to forget it");
    await shot(page, "tokens");
  });

  await step("a command line is approved, with less than it asked for", async () => {
    const post = (path: string, body: object) =>
      fetch(`${url}/api/v1/auth/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const asked = (await (
      await post("device", { client: "igloo on maya-laptop", scope: "admin" })
    ).json()) as { deviceCode: string; userCode: string; url: string };

    // Signed out, it asks for the password first and comes back.
    const other = await newPage();
    await other.goto(asked.url);
    await other.locator("[name=password]").fill(PASSWORD);
    await other.keyboard.press("Enter");
    await other.getByText("igloo on maya-laptop").waitFor();
    check(
      (await other.locator("main").innerText()).includes(asked.userCode),
      "the code to compare",
    );
    await shot(other, "connect-command-line");
    await other.getByRole("radio", { name: /^Read See/ }).check();
    await press(other, "Allow");
    await other.getByText("You can go back to your terminal.").waitFor();

    const { token } = (await (
      await post("device/token", { deviceCode: asked.deviceCode })
    ).json()) as { token: string };
    const headers = { authorization: `Bearer ${token}` };
    check((await fetch(`${url}/api/v1/datasets/birds`, { headers })).ok, "it to read");
    check(
      (await fetch(`${url}/api/v1/buckets`, { headers })).status === 403,
      "it not to see the buckets, as it was given less than it asked for",
    );
  });

  await step("files upload once the owner allows it, and stay when it forgets", async () => {
    await page.goto(`${url}/admin/buckets/${bucket.bucket}?tab=connection`);
    await press(page, "Allow uploads");
    await press(page, "Check and allow");
    await page.getByRole("button", { name: "Make it read-only" }).waitFor();
    await page.getByRole("link", { name: "Datasets", exact: true }).click();
    await page.locator("[data-dataset=birds] a").click();
    await page.getByRole("link", { name: "Upload" }).click();
    await page.locator("[name=folder]").fill("2026");
    // Big enough to go up in parts.
    const parts = Buffer.alloc(20 * 1024 * 1024, "day,count\n");
    await page.getByTestId("files").setInputFiles([
      { name: "big.csv", mimeType: "text/csv", buffer: parts },
      { name: "small.csv", mimeType: "text/csv", buffer: Buffer.from("day,count\n") },
    ]);
    await page.locator('[data-upload="2026/small.csv"][data-state=done]').waitFor();
    await page.locator('[data-upload="2026/big.csv"][data-state=done]').waitFor();
    await page
      .getByTestId("files")
      .setInputFiles([{ name: "small.csv", mimeType: "text/csv", buffer: Buffer.from("other\n") }]);
    await page.getByText("There is already a file with this name").waitFor();
    await shot(page, "upload");

    await page.getByRole("link", { name: "Details" }).click();
    await press(page, "Forget this dataset");
    await press(page, "Forget it");
    await page.waitForURL(`${url}/admin`);
    const names = (await bucket.contents()).map((entry) => entry.split(" ")[0]);
    for (const name of ["birds/eiders.csv", "birds/2026/big.csv", "birds/2026/small.csv"]) {
      check(names.includes(name), `${name} in the bucket, not ${names.join(", ")}`);
    }
    check(names.length === before.length + 2, `nothing else in the bucket: ${names.join(", ")}`);
  });

  await step("the rest of the console", async () => {
    await page.goto(`${url}/admin`);
    await page.locator("[data-dataset=tide-levels]").waitFor();
    await shot(page, "console");
    await page.goto(`${url}/admin/buckets/${bucket.bucket}?tab=connection`);
    await press(page, "Check again");
    await page.locator("[data-check=read][data-status=pass]").waitFor();
    await shot(page, "bucket");
    await page.goto(`${url}/admin/settings`);
    await press(page, "Sign out");
    await page.waitForURL((at: URL) => !at.pathname.startsWith("/admin"));
    await page.goto(`${url}/admin`);
    await page.waitForURL(/\/login/);
  });

  check(problems.length === 0, `no problems on the pages, but:\n${problems.join("\n")}`);
  console.log(`\n${steps.length} steps passed. Screenshots are in ${SHOTS}`);
} catch (error) {
  for (const context of browser.contexts()) {
    for (const [i, open] of context.pages().entries()) {
      const at = join(SHOTS, `failed-${browser.contexts().indexOf(context)}-${i}.png`);
      await open.screenshot({ path: at }).catch(() => {});
    }
  }
  if (problems.length) console.error(problems.join("\n"));
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
  await s3.stop();
  await rm(data, { recursive: true, force: true });
}
