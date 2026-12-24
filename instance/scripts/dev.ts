/**
 * An instance to work on: a bucket of sample data on this machine, the server
 * and its pages, both restarting as you edit.
 *
 *   bun run dev              password: "local password"
 *   bun run dev --no-web     the server alone
 *   bun run dev --fresh      nobody has set it up, and no bucket is connected
 *
 * Needs versitygw (see packages/storage/README.md). Nothing it makes outlives
 * it. Open the address it prints (Vite's): the server takes that for its own
 * address, and Vite passes the server's paths on to it.
 */
import { startS3Server } from "@igloo/storage/testing";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sampleFiles } from "../test/sample.ts";

const web = !process.argv.includes("--no-web");
const fresh = process.argv.includes("--fresh");
const root = join(import.meta.dir, "..");
const port = process.env.PORT ?? "8787";
const address = `http://127.0.0.1:${web ? "5173" : port}`;

const s3 = await startS3Server({ corsAllowOrigin: address });
const bucket = await s3.createBucket("sample");
await bucket.put(sampleFiles());
const dataDir = await mkdtemp(join(tmpdir(), "igloo-dev-"));

const env = {
  ...process.env,
  PORT: port,
  IGLOO_PUBLIC_URL: address,
  IGLOO_DATA_DIR: dataDir,
  ...(fresh
    ? { IGLOO_SETUP_CODE: "local-setup-code" }
    : { IGLOO_PASSWORD: "local password", ...bucket.env, IGLOO_S3_ACCESS: "write" }),
};
console.log(`
  Address      ${address}
  ${fresh ? "Setup code   local-setup-code" : "Password     local password"}

  To connect the sample bucket by hand:
  AWS_ENDPOINT_URL=${s3.endpoint}
  AWS_REGION=${s3.region}
  AWS_S3_BUCKET=${bucket.bucket}
  AWS_ACCESS_KEY_ID=${bucket.connection.accessKeyId}
  AWS_SECRET_ACCESS_KEY=${bucket.connection.secretAccessKey}
`);

const stdio: ["inherit", "inherit", "inherit"] = ["inherit", "inherit", "inherit"];
const children = [
  Bun.spawn([process.execPath, "--watch", "src/server.ts"], { cwd: root, env, stdio }),
  ...(web
    ? [
        Bun.spawn([process.execPath, "--bun", "vite", "--port", "5173", "--strictPort"], {
          cwd: join(root, "web"),
          env: { ...process.env, IGLOO_DEV_SERVER: `http://127.0.0.1:${port}` },
          stdio,
        }),
      ]
    : []),
];

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  await Promise.all(children.map((child) => child.exited));
  await Promise.all([s3.stop(), rm(dataDir, { recursive: true, force: true })]);
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
// One without the other is no use.
await Promise.race(children.map((child) => child.exited));
await stop();
