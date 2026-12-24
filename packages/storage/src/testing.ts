/**
 * A real S3 server on this machine for tests: versitygw (Apache 2.0) over a
 * temporary directory. Needs no Docker, but the binary has to be installed;
 * without it startS3Server throws with the command to run.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { Connection } from "./connection.ts";
import { openStore, type Store } from "./store.ts";

const INSTALL = "go install github.com/versity/versitygw/cmd/versitygw@v1.8.0";

export interface TestBucket {
  bucket: string;
  /** Writable, with a key that reaches this bucket and no other on the server. */
  connection: Connection;
  /** The IGLOO_S3_* settings for it, read-only unless changed. */
  env: Record<string, string>;
  store: Store;
  /** Put files there as their owner would, without Igloo. */
  put(files: Record<string, string | Uint8Array>): Promise<void>;
  /** Everything really in it, as "key etag". */
  contents(): Promise<string[]>;
}

export interface TestS3Server {
  endpoint: string;
  region: string;
  /** A new bucket with an access key of its own. */
  createBucket(name?: string): Promise<TestBucket>;
  /** Stops the server and deletes its files. */
  stop(): Promise<void>;
}

/**
 * Start an empty server on a free port. Call stop() in afterAll.
 * `corsAllowOrigin`: a site whose pages may use signed links; none by default.
 */
export async function startS3Server({
  corsAllowOrigin,
}: { corsAllowOrigin?: string } = {}): Promise<TestS3Server> {
  const binary = findBinary();
  const root = await mkdtemp(join(tmpdir(), "igloo-s3-"));
  const [data, meta, iam] = ["data", "meta", "iam"].map((dir) => join(root, dir));
  await Promise.all([data, meta, iam].map((dir) => mkdir(dir!)));
  const region = "us-east-1";
  const admin = { accessKeyId: "admin", secretAccessKey: crypto.randomUUID() };
  const env = {
    PATH: process.env.PATH,
    ROOT_ACCESS_KEY: admin.accessKeyId,
    ROOT_SECRET_KEY: admin.secretAccessKey,
    ...(corsAllowOrigin && { VGW_CORS_ALLOW_ORIGIN: corsAllowOrigin }),
  };

  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const child = spawn(
    binary,
    // prettier-ignore
    ["--port", `127.0.0.1:${port}`, "--region", region, "--iam-dir", iam!, "--quiet",
      "posix", "--sidecar", meta!, data!],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  const cleanUp = () => {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  };
  // Also when a test run ends without reaching stop().
  process.once("exit", cleanUp);
  const stop = async () => {
    process.off("exit", cleanUp);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
    cleanUp();
  };

  try {
    await waitUntilReady(child, endpoint);
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    endpoint,
    region,
    async createBucket(name = `bucket-${crypto.randomUUID().slice(0, 8)}`) {
      const credentials = { accessKeyId: `key-${name}`, secretAccessKey: crypto.randomUUID() };
      const { status, stderr, stdout } = spawnSync(
        binary,
        // prettier-ignore
        ["admin", "--access", admin.accessKeyId, "--secret", admin.secretAccessKey,
          "--region", region, "--endpoint-url", endpoint, "create-user",
          "--access", credentials.accessKeyId, "--secret", credentials.secretAccessKey,
          // May create buckets, and can use only its own.
          "--role", "userplus"],
        { env: { PATH: process.env.PATH }, encoding: "utf8" },
      );
      if (status !== 0) throw new Error(`Couldn't create a test S3 user: ${stderr || stdout}`);
      const client = new S3Client({ endpoint, region, forcePathStyle: true, credentials });
      await client.send(new CreateBucketCommand({ Bucket: name }));
      const connection: Connection = {
        endpoint,
        region,
        bucket: name,
        prefix: "",
        pathStyle: true,
        access: "write",
        ...credentials,
      };
      return {
        bucket: name,
        connection,
        env: {
          IGLOO_S3_ENDPOINT: endpoint,
          IGLOO_S3_REGION: region,
          IGLOO_S3_BUCKET: name,
          IGLOO_S3_ACCESS_KEY_ID: credentials.accessKeyId,
          IGLOO_S3_SECRET_ACCESS_KEY: credentials.secretAccessKey,
          IGLOO_S3_FORCE_PATH_STYLE: "1",
        },
        store: openStore(connection),
        async put(files) {
          for (const [Key, Body] of Object.entries(files)) {
            await client.send(new PutObjectCommand({ Bucket: name, Key, Body }));
          }
        },
        async contents() {
          const { Contents } = await client.send(new ListObjectsV2Command({ Bucket: name }));
          return (Contents ?? []).map((o) => `${o.Key} ${o.ETag}`).sort();
        },
      };
    },
    stop,
  };
}

function findBinary(): string {
  if (process.env.VERSITYGW) {
    if (existsSync(process.env.VERSITYGW)) return process.env.VERSITYGW;
    throw new Error(`VERSITYGW points to ${process.env.VERSITYGW}, which doesn't exist`);
  }
  const found =
    Bun.which("versitygw") ??
    [process.env.GOBIN, join(process.env.GOPATH ?? join(homedir(), "go"), "bin")]
      .map((dir) => dir && join(dir, "versitygw"))
      .find((path) => path && existsSync(path));
  if (found) return found;
  throw new Error(
    `These tests need versitygw, a local S3 server. Install it (Go 1.26 or later) with:\n\n` +
      `  ${INSTALL}\n\nIt is looked for on PATH, in $GOBIN and in ~/go/bin; or set VERSITYGW to its path.`,
  );
}

async function waitUntilReady(child: ChildProcess, endpoint: string): Promise<void> {
  let stderr = "";
  let stopped: string | undefined;
  child.stderr?.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)));
  child.once("error", (error) => (stopped = error.message));
  child.once("exit", (code) => (stopped ??= `exit code ${code}`));
  for (let i = 0; i < 200; i++) {
    if (stopped) throw new Error(`versitygw stopped (${stopped}): ${stderr}`);
    const answered = await fetch(endpoint).then(
      () => true,
      () => false,
    );
    if (answered) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`versitygw did not start within 10 seconds: ${stderr}`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}
