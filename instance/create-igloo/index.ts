#!/usr/bin/env bun
/**
 * `bun create igloo [folder]`: make a folder that deploys an igloo instance.
 *
 * The folder holds the owner's settings (igloo.config.json) and depends on
 * @igloo-data/instance, which ships the prebuilt Worker and the igloo CLI. It
 * is meant to be its own git repo: commit it, and updating igloo is bumping
 * that dependency.
 *
 *   --from <spec>   install @igloo-data/instance from <spec> instead of npm
 *                   (a version, a tarball path or URL)
 *   --no-deploy     stop after setup
 *   --update        in an instance's folder: move it to this version of igloo,
 *                   with the Cloudflare tools that go with it
 */
import { $ } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

declare const IGLOO_VERSION: string;
declare const CF_VERSION: string;
declare const WRANGLER_VERSION: string;

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args.splice(i, 2)[1];
};
const from = flag("--from");
const noDeploy = args.includes("--no-deploy");
const dependencies = {
  "@igloo-data/instance": from ? resolveSpec(from) : `^${IGLOO_VERSION}`,
  cf: CF_VERSION,
  wrangler: WRANGLER_VERSION,
};
if (args.includes("--update")) await update();

const folder = args.find((a) => !a.startsWith("--")) ?? "my-igloo";
const dir = resolve(folder);

if (existsSync(dir) && readdirSync(dir).length > 0) {
  console.error(`${folder} already exists and isn't empty.`);
  process.exit(1);
}

console.log(`\n❄  Creating an igloo instance in ${folder}\n`);
mkdirSync(dir, { recursive: true });

const files: Record<string, string> = {
  "package.json":
    JSON.stringify(
      {
        name:
          basename(dir)
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^[._]+/, "") || "my-igloo",
        private: true,
        type: "module",
        scripts: {
          setup: "igloo setup",
          deploy: "igloo deploy",
          dev: "igloo dev",
          secrets: "igloo secrets",
        },
        dependencies,
      },
      null,
      2,
    ) + "\n",
  "cloudflare.config.ts": `import { defineIgloo } from "@igloo-data/instance/config";

// Your settings are in igloo.config.json (\`bun run setup\` writes it).
export default defineIgloo({ dir: import.meta.dirname });
`,
  // cf still takes some settings from a wrangler config: the pages' directory, for one.
  "wrangler.config.ts": `export { default } from "@igloo-data/instance/wrangler";\n`,
  ".github/workflows/deploy.yml": `name: Deploy

# Deploys this igloo instance on every push to main, using the repo secret
# CLOUDFLARE_API_TOKEN. Without the secret, it skips with a notice.
on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: deploy
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
    steps:
      - name: No token, no deploy
        if: env.CLOUDFLARE_API_TOKEN == ''
        run: echo "::notice::Not deploying. Add the CLOUDFLARE_API_TOKEN repo secret to deploy on push."
      - uses: actions/checkout@v5
        if: env.CLOUDFLARE_API_TOKEN != ''
      - uses: oven-sh/setup-bun@v2
        if: env.CLOUDFLARE_API_TOKEN != ''
      - run: bun install --frozen-lockfile
        if: env.CLOUDFLARE_API_TOKEN != ''
      - run: bun run deploy
        if: env.CLOUDFLARE_API_TOKEN != ''
`,
  ".gitignore": "node_modules/\n.cloudflare/\n.wrangler/\n",
  "README.md": `# My igloo

An [igloo](https://github.com/cldixon/igloo) instance on Cloudflare. Its settings are in \`igloo.config.json\`; the code comes from [\`@igloo-data/instance\`](https://www.npmjs.com/package/@igloo-data/instance).

| Command           | What it does                                                                      |
| ----------------- | --------------------------------------------------------------------------------- |
| \`bun run setup\`   | Change the Worker's name, the bucket or the domain (re-run any time)              |
| \`bun run deploy\`  | Deploy. The first deploy prints the setup code that claims the instance           |
| \`bun run secrets\` | Set and print a new setup code                                                    |
| \`bun run dev\`     | Run it on http://127.0.0.1:8787 (\`bun run dev --local\`: with a simulated bucket) |

**Update igloo:** \`bunx create-igloo@latest --update\`, then \`bun run deploy\`. The database updates itself.

**Deploy on push (optional):** \`.github/workflows/deploy.yml\` deploys every push to \`main\` once this repo has the secret \`CLOUDFLARE_API_TOKEN\` (a Cloudflare API token from the "Edit Cloudflare Workers" template). Until then it skips, and \`bun run deploy\` from your computer is all you need. To add it: \`gh secret set CLOUDFLARE_API_TOKEN\`, or the repo's Settings, then Secrets and variables, then Actions.
`,
};
for (const [name, content] of Object.entries(files)) {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), content);
}
console.log("✓ Wrote the instance folder");

await install(dir);
console.log("✓ Installed @igloo-data/instance");

if ((await $`git --version`.nothrow().quiet()).exitCode === 0) {
  await $`git init -q`.cwd(dir).nothrow();
}

const whoami = await $`bunx cf auth whoami --json`.cwd(dir).nothrow().quiet();
let signedIn = false;
try {
  signedIn = whoami.exitCode === 0 && JSON.parse(whoami.stdout.toString()).authenticated;
} catch {
  // Unparseable output means cf could not report a session.
}
if (!signedIn) {
  console.log("\nSign in to Cloudflare (a browser window opens):");
  await interactive(["bunx", "cf", "auth", "login"]);
}

await interactive(["bunx", "igloo", "setup"]);

const answer = noDeploy ? null : prompt("Deploy it now? [Y/n]");
if (answer !== null && answer.trim().toLowerCase() !== "n") {
  await interactive(["bunx", "igloo", "deploy"]);
}

console.log(
  `Done. Your instance lives in ${folder}: commit it, and deploy with \`bun run deploy\`.\n`,
);

/** Update the instance in this folder. Its settings and its own files stay as they are. */
async function update(): Promise<never> {
  const file = resolve("package.json");
  const own = existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : {};
  if (!own.dependencies?.["@igloo-data/instance"]) {
    console.error("There is no igloo instance in this folder. Run this where its package.json is.");
    process.exit(1);
  }
  Object.assign(own.dependencies, dependencies);
  writeFileSync(file, JSON.stringify(own, null, 2) + "\n");
  await install(process.cwd());
  console.log(`✓ Updated to igloo ${IGLOO_VERSION}. Next: bun run deploy`);
  process.exit(0);
}

async function install(where: string) {
  const { exitCode, stderr } = await $`bun install`.cwd(where).nothrow().quiet();
  if (exitCode === 0) return;
  console.error(`Couldn't install the packages:\n${stderr}`);
  process.exit(1);
}

/** Run a command in the new folder with this terminal, so it can prompt. */
async function interactive(cmd: string[]) {
  const code = await Bun.spawn(cmd, { cwd: dir, stdio: ["inherit", "inherit", "inherit"] }).exited;
  if (code !== 0) process.exit(code);
}

/** A local tarball path becomes absolute, so the new folder can install it. */
function resolveSpec(spec: string): string {
  return /^(\.|\/).*\.tgz$/.test(spec) ? resolve(spec) : spec;
}
