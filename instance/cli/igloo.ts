#!/usr/bin/env bun
/**
 * igloo: set up, deploy and look after one igloo instance on Cloudflare. Runs
 * in the folder that holds its igloo.config.json (a deploy folder made by
 * `bun create igloo`, or `instance/` in the igloo repo).
 *
 *   igloo setup     ask for the settings, create the R2 bucket, write
 *                   igloo.config.json (safe to re-run)
 *   igloo deploy    deploy the Worker; the first time, also give it its secret
 *                   and print the setup code that claims it
 *   igloo secrets   set a new setup code and print it
 *   igloo dev       run the Worker on this computer (`--local`: also a
 *                   simulated bucket)
 */
import { generateToken } from "@igloo/platform";
import { $ } from "bun";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  configPath,
  DEFAULTS,
  loadIglooConfig,
  readConfigFile,
  type IglooConfig,
} from "../config.ts";

const root = process.cwd();
const [command, ...rest] = process.argv.slice(2);

const commands: Record<string, () => Promise<void>> = { setup, deploy, secrets, dev };
const run = command ? commands[command] : undefined;
if (!run) {
  console.log("Usage: igloo <setup|deploy|secrets|dev>");
  process.exit(command ? 1 : 0);
}
requireTools();
await run();

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * The folder pins cf and wrangler itself, so updating this package alone can
 * leave them too old to understand its config. Say so before cf fails on it.
 */
function requireTools() {
  const own = join(import.meta.dirname, "package.json");
  const wanted: Record<string, string> = existsSync(own)
    ? (JSON.parse(readFileSync(own, "utf-8")).peerDependencies ?? {})
    : {};
  const old = Object.entries(wanted).filter(([name, range]) => {
    const path = join(root, "node_modules", name, "package.json");
    return (
      existsSync(path) &&
      !Bun.semver.satisfies(JSON.parse(readFileSync(path, "utf-8")).version, range)
    );
  });
  if (old.length === 0) return;
  const packages = Object.entries(wanted).map(([name, range]) => `${name}@${range}`);
  stop(
    `This version of igloo needs newer Cloudflare tools (${old.map(([name]) => name).join(", ")}).\n` +
      `Run this, then try again:\n\n  bun add ${packages.map((p) => `"${p}"`).join(" ")}\n`,
  );
}

function ask(question: string, fallback: string): string {
  const answer = prompt(`${question} [${fallback}]:`);
  return answer?.trim() || fallback;
}

async function requireAuth() {
  const whoami = await $`bunx cf auth whoami --json`.nothrow().quiet();
  let authenticated = false;
  try {
    authenticated = whoami.exitCode === 0 && JSON.parse(whoami.stdout.toString()).authenticated;
  } catch {
    // Unparseable output means cf could not report a session.
  }
  if (!authenticated) stop("Not signed in to Cloudflare. Run: bunx cf auth login");
}

async function setup() {
  console.log("\n❄  igloo setup\n");
  // Setup may create the file IGLOO_CONFIG names, and runs cf (which evaluates
  // the config) before there is one; everything else requires it.
  process.env.IGLOO_SETUP = "1";
  $.env(process.env);
  await requireAuth();

  const file = configPath(root);
  // Re-running setup offers the current answers as the defaults.
  const current: Partial<IglooConfig> = readConfigFile(root) ?? {};

  const worker = ask("Worker name", current.worker ?? DEFAULTS.worker);
  const bucket = ask("R2 bucket name", current.bucket ?? DEFAULTS.bucket);
  const domainAnswer = prompt(
    `Custom domain, on a zone in your Cloudflare account (blank for none, "-" to remove) [${current.domain ?? ""}]:`,
  )?.trim();
  const domain = domainAnswer === "-" ? "" : domainAnswer || current.domain || "";

  // Creating a bucket that already exists is an error, so check the list first.
  const listing = await $`bunx cf r2 buckets list --name-contains ${bucket} --per-page 1000`
    .nothrow()
    .quiet();
  if (listing.exitCode !== 0) {
    stop(
      `Couldn't list your R2 buckets. If you have never used R2, turn it on first (it has a free tier): ` +
        `https://dash.cloudflare.com/?to=/:account/r2\n\n${listing.stderr}${listing.stdout}`,
    );
  }
  const { buckets = [] } = JSON.parse(listing.stdout.toString()) as {
    buckets?: { name: string }[];
  };
  if (buckets.some(({ name }) => name === bucket)) {
    console.log(`\n✓ R2 bucket "${bucket}" already exists`);
  } else {
    const created = await $`bunx cf r2 buckets create --name ${bucket}`.nothrow().quiet();
    if (created.exitCode !== 0) {
      stop(`Couldn't create the R2 bucket "${bucket}":\n${created.stderr}${created.stdout}`);
    }
    console.log(`\n✓ Created R2 bucket "${bucket}"`);
  }

  const config: IglooConfig = { ...current, worker, bucket, domain: domain || null };
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");

  console.log(`✓ Wrote ${basename(file)}`);
  console.log(
    domain
      ? `✓ It will be at https://${domain} (the zone must be on your account)\n`
      : `✓ No custom domain: it will be on *.workers.dev\n`,
  );
  console.log("Next: bun run deploy\n");
}

/** The names of the Worker's secrets, or null when there is no such Worker yet. */
async function secretNames(worker: string): Promise<Set<string> | null> {
  const listed = await $`bunx cf workers secrets list --worker ${worker}`.nothrow().quiet();
  const output = `${listed.stdout}${listed.stderr}`;
  if (listed.exitCode === 0) {
    return new Set((JSON.parse(listed.stdout.toString()) as { name: string }[]).map((s) => s.name));
  }
  if (/"status":\s*404|does not exist/.test(output)) return null;
  // Guessing here could replace a running instance's secret and sign its owner out.
  stop(`Couldn't look up the Worker "${worker}":\n${output.trim()}`);
}

async function deploy() {
  const { worker, domain } = loadIglooConfig(root);
  if (rest.includes("--dry-run")) process.exit(await cf("deploy", ...rest));

  const existing = await secretNames(worker);
  const added: Record<string, string> = {};
  // Everything the instance signs and encrypts hangs on it, so it is made once and never replaced.
  if (!existing?.has("IGLOO_SECRET")) {
    added.IGLOO_SECRET = generateToken(32);
    // CI logs can be public, and the setup code claims the instance.
    if (!process.env.CI && !existing?.has("IGLOO_SETUP_CODE")) {
      added.IGLOO_SETUP_CODE = generateToken(12);
    }
  }
  const code = await withSecretsFile(added, (options) => cf("deploy", ...options, ...rest));
  if (code !== 0) process.exit(code);
  if (!added.IGLOO_SECRET) return;

  if (added.IGLOO_SETUP_CODE) return printSetupCode(added.IGLOO_SETUP_CODE, domain);
  if (existing?.has("IGLOO_SETUP_CODE")) return;
  console.log(
    "\nNo setup code was set, since CI logs may be public. Run `bun run secrets` on your own\n" +
      "computer to get one, then claim the instance with it.\n",
  );
}

async function secrets() {
  const { worker, domain } = loadIglooConfig(root);
  await requireAuth();
  if (!(await secretNames(worker))?.has("IGLOO_SECRET")) {
    stop("This instance isn't deployed yet. Run `bun run deploy`, which also makes a setup code.");
  }
  const setupCode = generateToken(12);
  const updated =
    await $`bunx cf workers secrets update IGLOO_SETUP_CODE --worker ${worker} --type secret_text --text ${setupCode}`
      .nothrow()
      .quiet();
  if (updated.exitCode !== 0) stop(`Couldn't set it:\n${updated.stderr}${updated.stdout}`);
  printSetupCode(setupCode, domain);
}

function printSetupCode(setupCode: string, domain?: string | null) {
  console.log(`\nSetup code: ${setupCode}`);
  console.log(
    `Open ${domain ? `https://${domain}/admin` : "/admin on the address above"}, sign in with your ` +
      "AT Protocol account (Bluesky works)\nand enter the code. That makes the instance yours.\n",
  );
}

/** The secrets go up with the code that needs them, from a file only this user can read. */
async function withSecretsFile(
  values: Record<string, string>,
  deployWith: (options: string[]) => Promise<number>,
): Promise<number> {
  if (Object.keys(values).length === 0) return deployWith([]);
  const dir = await mkdtemp(join(tmpdir(), "igloo-"));
  try {
    const file = join(dir, "secrets.json");
    writeFileSync(file, JSON.stringify(values), { mode: 0o600 });
    return await deployWith(["--secrets-file", file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function dev() {
  const options = rest.filter((option) => option !== "--local");
  const local = options.length !== rest.length;
  console.log("Setup code, on this computer: igloo-dev");
  process.exit(await cf("dev", ...(local ? ["--mode", "local"] : []), ...options));
}

/** Run cf with this terminal, so it can prompt. */
function cf(...args: string[]): Promise<number> {
  return Bun.spawn(["bunx", "cf", ...args], {
    cwd: root,
    stdio: ["inherit", "inherit", "inherit"],
  }).exited;
}
