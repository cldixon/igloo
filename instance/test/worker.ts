/** Runs the instance's Worker for tests: what `cf build` makes, in workerd, with a simulated bucket. */
import type { TestNetwork } from "@igloo/spaces/testing";
import { Miniflare, type MiniflareOptions } from "miniflare";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, SETUP_CODE } from "./support.ts";

export const SECRET = "a secret for tests that is long enough";

const root = join(import.meta.dir, "..");
const output = join(root, ".cloudflare/output/v1/workers/default");
const { worker: WORKER, bucket: BUCKET } = await Bun.file(
  join(root, "igloo.config.example.json"),
).json();

export type TestWorker = {
  url: string;
  bucketName: string;
  bucket: Awaited<ReturnType<Miniflare["getR2Bucket"]>>;
  /** What the Worker and its Durable Object have printed. */
  log: string[];
  /** Everything the Durable Object has on disk. */
  database(): Promise<Buffer>;
  stop(): Promise<void>;
  /** Start again after stop(), with the same address and bucket. */
  restart(options?: { env?: Record<string, string>; loseDatabase?: boolean }): Promise<TestWorker>;
  /** Stop, and delete everything. */
  remove(): Promise<void>;
};

let built: Promise<void> | undefined;

/** The same command that packs the published Worker, once per run. */
function build(): Promise<void> {
  built ??= (async () => {
    if (!existsSync(join(root, "web/build/index.html"))) {
      throw new Error("Build the console first: bun run --cwd instance build");
    }
    const cf = Bun.spawn(["bunx", "cf", "build"], {
      cwd: root,
      env: { ...process.env, IGLOO_CONFIG: "igloo.config.example.json" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      cf.exited,
      new Response(cf.stdout).text(),
      new Response(cf.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`cf build failed:\n${out}\n${err}`);
  })();
  return built;
}

export async function startWorker(
  network: Pick<TestNetwork, "plcUrl" | "handleResolver">,
  env: Record<string, string> = {},
): Promise<TestWorker> {
  await build();
  const config = JSON.parse(await readFile(join(output, "worker.config.json"), "utf-8"));
  const contents = await readFile(join(output, "bundle/worker.js"), "utf-8");
  const dir = await mkdtemp(join(tmpdir(), "igloo-worker-"));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;

  const start = async (settings: Record<string, string>): Promise<TestWorker> => {
    const text = Object.entries(settings).map(([k, value]) => [k, { type: "text", value }]);
    const { AI: _remoteOnly, ...bindings } = config.env;
    const log: string[] = [];
    const mf = new Miniflare({
      host: "127.0.0.1",
      port,
      logRequests: false,
      enableDevRegistry: false,
      resourcePersistencePath: dir,
      handleStructuredLogs: ({ message }: { message: string }) => log.push(message),
      workers: [
        {
          config: {
            ...config,
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm", contents } },
            },
            env: {
              ...bindings,
              BUCKET: { type: "r2", name: BUCKET },
              ...Object.fromEntries(text),
            },
            assets: { ...config.assets, directory: join(output, "assets"), hasUserWorker: true },
          },
          dev: { rootPath: join(output, "bundle") },
        },
      ],
    } as MiniflareOptions);
    await mf.ready;
    const stop = () => mf.dispose();
    const objects = join(dir, "do");
    return {
      url,
      bucketName: BUCKET,
      bucket: await mf.getR2Bucket("BUCKET", WORKER),
      log,
      async database() {
        const files = await readdir(objects, { recursive: true, withFileTypes: true });
        const stored = files.filter((file) => file.isFile());
        return Buffer.concat(
          await Promise.all(stored.map((file) => readFile(join(file.parentPath, file.name)))),
        );
      },
      stop,
      async restart({ env = {}, loseDatabase } = {}) {
        if (loseDatabase) await rm(objects, { recursive: true });
        return start({ ...settings, ...env });
      },
      async remove() {
        await stop();
        await rm(dir, { recursive: true, force: true });
      },
    };
  };
  return start({
    IGLOO_SECRET: SECRET,
    IGLOO_SETUP_CODE: SETUP_CODE,
    IGLOO_MAIN_SITE: "",
    IGLOO_PLC_URL: network.plcUrl,
    IGLOO_HANDLE_RESOLVER: network.handleResolver,
    ...env,
  });
}
