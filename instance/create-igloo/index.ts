#!/usr/bin/env bun
/**
 * `bun create igloo [folder]`: a folder that runs an Igloo. It holds the owner's
 * settings and depends on @igloo-data/instance, so it can be a repository of its
 * own, and updating is moving that dependency.
 *
 *   --from <spec>   take @igloo-data/instance from there: a version or a tarball
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import example from "../../deploy/igloo.example.yaml" with { type: "text" };

/** Filled in when the package is made. */
declare const IGLOO_VERSION: string;
declare const BUN_VERSION: string;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const exampleText: string = example;
let folder = "my-igloo";
let from: string | undefined;
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { from: { type: "string" } },
  });
  folder = positionals[0] ?? folder;
  from = values.from;
} catch (error) {
  fail(`${(error as Error).message}\nUsage: bun create igloo [folder]`);
}
const dir = resolve(folder);
if (existsSync(dir) && readdirSync(dir).length > 0) {
  fail(`${folder} already exists and isn't empty.`);
}

const name =
  basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+/, "") || "my-igloo";
const manifest = {
  name,
  private: true,
  type: "module",
  packageManager: `bun@${BUN_VERSION}`,
  scripts: { start: "igloo-instance" },
  dependencies: { "@igloo-data/instance": from ?? `^${IGLOO_VERSION}` },
};
const files: Record<string, string> = {
  "package.json": `${JSON.stringify(manifest, null, 2)}\n`,
  // Everything commented out: buckets can be connected on the page just as well.
  "igloo.yaml": `# Buckets to connect, if you would rather keep them here than connect them on the page.
# Uncomment what you need. Keys go in variables: in .env here, and in your host's settings.
${exampleText
  .split("\n")
  .slice(2)
  .map((line) => (line ? `# ${line}` : line))
  .join("\n")}`,
  ".gitignore": "node_modules/\ndata/\n.env\n",
  "README.md": `# ${name}

An [Igloo](https://github.com/cldixon/igloo): a clean layer over the files in your own object storage.

\`\`\`sh
bun run start                        # http://localhost:8080, with a setup code in the output
bun update @igloo-data/instance      # update
\`\`\`

\`data/\` holds names, tokens and bucket connections. Back it up, and keep it out of the repository.
\`igloo.yaml\` can declare buckets.

## On Railway

Make a service from this repository, attach a volume at \`/data\`, and give it a domain. The setup code
is in the deploy's log. Every push deploys.
`,
};
mkdirSync(dir, { recursive: true });
for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, path), content);

const install = Bun.spawnSync(["bun", "install"], {
  cwd: dir,
  stdio: ["ignore", "ignore", "inherit"],
});
if (install.exitCode !== 0) {
  fail(`Made ${folder}, but installing failed. Run bun install in it to try again.`);
}

console.log(`
Your igloo is in ${folder}. Start it:

  cd ${folder}
  bun run start

It prints an address and a setup code. Connect a bucket on its page.`);
