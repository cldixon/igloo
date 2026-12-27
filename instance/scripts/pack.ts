/**
 * Makes the npm packages, in dist/:
 *
 *   @igloo-data/instance   the server and its pages, bundled, with no dependencies
 *   create-igloo           `bun create igloo`: a folder that runs that package
 *
 *   bun run pack           make them
 *   bun run pack --check   and create a folder with them, and start it
 */
import { $ } from "bun";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import own from "../package.json" with { type: "json" };

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const { version } = own;
const engines = { bun: ">=1.3.0" };

rmSync(dist, { recursive: true, force: true });

async function bundle(entry: string, outdir: string, define: Record<string, string> = {}) {
  await Bun.build({ entrypoints: [join(root, entry)], outdir, target: "bun", define });
}
async function pack(folder: string, manifest: object) {
  const shared = {
    version,
    type: "module",
    license: "MIT",
    homepage: "https://github.com/cldixon/igloo#readme",
    engines,
  };
  await Bun.write(
    join(folder, "package.json"),
    `${JSON.stringify({ ...shared, ...manifest }, null, 2)}\n`,
  );
  cpSync(join(root, "../LICENSE"), join(folder, "LICENSE"));
  await $`npm pack --pack-destination ${dist}`.cwd(folder).quiet();
}
const repository = (directory: string) => ({
  type: "git",
  url: "git+https://github.com/cldixon/igloo.git",
  directory,
});

await $`bun run build`.cwd(root);
const instance = join(dist, "instance");
// The same places as in the source, since the server finds its pages and helper from where it is.
await bundle("src/server.ts", join(instance, "src"));
await bundle("src/preview/parquet-child.ts", join(instance, "src"));
cpSync(join(root, "web/build"), join(instance, "web/build"), { recursive: true });
cpSync(join(root, "npm"), instance, { recursive: true });
await pack(instance, {
  name: "@igloo-data/instance",
  description: own.description,
  repository: repository("instance"),
  bin: { "igloo-instance": "igloo-instance.js" },
  files: ["igloo-instance.js", "src", "web"],
});

const create = join(dist, "create");
mkdirSync(create, { recursive: true });
await bundle("create-igloo/index.ts", create, {
  IGLOO_VERSION: JSON.stringify(version),
  BUN_VERSION: JSON.stringify(Bun.version),
});
cpSync(join(root, "create-igloo/README.md"), join(create, "README.md"));
await pack(create, {
  name: "create-igloo",
  description: "Create your own Igloo: a clean layer over your own object storage",
  repository: repository("instance/create-igloo"),
  bin: { "create-igloo": "index.js" },
  files: ["index.js"],
});
console.log(`Packed @igloo-data/instance and create-igloo ${version} into ${dist}`);

if (process.argv.includes("--check")) await check();

async function check() {
  const home = mkdtempSync(join(tmpdir(), "igloo-pack-"));
  const folder = join(home, "my-igloo");
  const tarball = join(dist, `igloo-data-instance-${version}.tgz`);
  try {
    await $`bun ${join(create, "index.js")} ${folder} --from ${tarball}`;
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const server = Bun.spawn(["bun", "run", "start"], {
      cwd: folder,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port) },
      stdio: ["ignore", "inherit", "inherit"],
    });
    try {
      const url = `http://127.0.0.1:${port}`;
      for (let tries = 0; ; tries++) {
        if (
          await fetch(`${url}/healthz`).then(
            (r) => r.ok,
            () => false,
          )
        )
          break;
        if (tries > 100 || server.exitCode !== null) throw new Error("The package doesn't start");
        await Bun.sleep(100);
      }
      const page = await fetch(url).then((r) => r.text());
      if (!page.includes("<html")) throw new Error("The package has no pages");
      if (!(await Bun.file(join(folder, "data/igloo.db")).exists())) {
        throw new Error("The database isn't in the folder's data/");
      }
    } finally {
      server.kill();
      await server.exited;
    }
    console.log("The packages install and start");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
