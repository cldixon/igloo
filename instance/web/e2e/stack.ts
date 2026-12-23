/**
 * An instance to drive a browser against: the real server with the built pages,
 * a real S3 server, and real AT Protocol account servers, all on this machine
 * and on free ports. `bun run dev --local` in instance/ is the same for people.
 */
import { startTestNetwork } from "@igloo/spaces/testing";
import { startS3Server } from "@igloo/storage/testing";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SETUP_CODE = "e2e-setup-code";
const INSTANCE = join(import.meta.dir, "../..");

export async function startStack({ settings = {} }: { settings?: Record<string, string> } = {}) {
  if (!existsSync(join(INSTANCE, "web/build/index.html"))) {
    throw new Error("Build the pages first: bun run --cwd instance build");
  }
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const network = await startTestNetwork();
  const s3 = await startS3Server({ corsAllowOrigin: url });
  const dataDir = await mkdtemp(join(tmpdir(), "igloo-e2e-"));
  const bucket = await s3.createBucket(network.owner.did);

  /** Start the server, with the same data and other settings when asked. */
  const serve = async (extra: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, "src/server.ts"], {
      cwd: INSTANCE,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...bucket.env,
        PORT: String(port),
        IGLOO_PUBLIC_URL: url,
        IGLOO_SECRET: "only for tests on this machine, never deployed",
        IGLOO_DATA_DIR: dataDir,
        IGLOO_SETUP_CODE: SETUP_CODE,
        IGLOO_MAIN_SITE: "",
        IGLOO_PLC_URL: network.plcUrl,
        IGLOO_HANDLE_RESOLVER: network.handleResolver,
        ...settings,
        ...extra,
      },
      stdio: ["ignore", process.env.E2E_VERBOSE ? "inherit" : "ignore", "inherit"],
    });
    for (let i = 0; ; i++) {
      if (
        await fetch(`${url}/healthz`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      if (child.exitCode !== null || i > 100) throw new Error("The instance didn't start");
      await Bun.sleep(100);
    }
    return child;
  };

  let server = await serve();
  const end = async () => {
    server.kill();
    await server.exited;
  };
  return {
    url,
    network,
    bucket,
    async restart(extra: Record<string, string>) {
      await end();
      server = await serve(extra);
    },
    async stop() {
      await end();
      await Promise.all([network.stop(), s3.stop()]);
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}
