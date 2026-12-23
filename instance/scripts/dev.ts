/**
 * The instance and its pages, both restarting as you edit:
 *
 *   bun run dev            with the IGLOO_* settings in the environment or .env
 *   bun run dev --local    with a bucket and AT Protocol accounts on this machine
 *   bun run dev --local --multi
 *
 * `--local` needs what the tests need: `versitygw` and Node. Nothing it makes
 * outlives it.
 *
 * Open the address it prints (Vite's). The server thinks that is its own
 * address, and Vite passes the server's paths on to it.
 */
import { startTestNetwork } from "@igloo/spaces/testing";
import { startS3Server } from "@igloo/storage/testing";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const address = "http://127.0.0.1:5173";
const port = process.env.PORT ?? "8787";
const cleanUp: (() => Promise<unknown>)[] = [];

let env: Record<string, string | undefined> = {
  ...process.env,
  PORT: port,
  IGLOO_PUBLIC_URL: address,
  IGLOO_SECRET: process.env.IGLOO_SECRET ?? "only for development on this machine",
  IGLOO_DATA_DIR: process.env.IGLOO_DATA_DIR ?? join(root, ".data"),
};

if (process.argv.includes("--local")) {
  const [network, s3, dataDir] = await Promise.all([
    startTestNetwork(),
    startS3Server({ corsAllowOrigin: address }),
    mkdtemp(join(tmpdir(), "igloo-dev-")),
  ]);
  cleanUp.push(network.stop, s3.stop, () => rm(dataDir, { recursive: true, force: true }));
  const multi = process.argv.includes("--multi");
  env = {
    ...env,
    ...(await s3.createBucket(network.owner.did)).env,
    IGLOO_DATA_DIR: dataDir,
    IGLOO_SETUP_CODE: "local-setup-code",
    IGLOO_MAIN_SITE: "",
    IGLOO_PLC_URL: network.plcUrl,
    IGLOO_HANDLE_RESOLVER: network.handleResolver,
    ...(multi && {
      IGLOO_MODE: "multi",
      IGLOO_UPLOADS: "on",
      IGLOO_ADMIN_DIDS: network.owner.did,
    }),
  };
  console.log("\nAccounts on the local network:");
  for (const { handle, password } of [network.owner, network.member, network.stranger]) {
    console.log(`  ${handle}  password: ${password}`);
  }
  if (!multi) console.log("Setup code: local-setup-code");
  console.log();
}

const stdio = ["inherit", "inherit", "inherit"] as const;
const children = [
  Bun.spawn([process.execPath, "--watch", "src/server.ts"], { cwd: root, env, stdio: [...stdio] }),
  Bun.spawn([process.execPath, "--bun", "vite", "--port", "5173", "--strictPort"], {
    cwd: join(root, "web"),
    env: { ...process.env, IGLOO_DEV_SERVER: `http://127.0.0.1:${port}` },
    stdio: [...stdio],
  }),
];

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  await Promise.all(children.map((child) => child.exited));
  await Promise.all(cleanUp.map((end) => end()));
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
// One without the other is no use.
await Promise.race(children.map((child) => child.exited));
await stop();
