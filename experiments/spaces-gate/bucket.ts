/**
 * A real S3 server on this machine, so signed links are checked by something
 * other than the code that made them. Needs versitygw (Apache 2.0):
 *   go install github.com/versity/versitygw/cmd/versitygw@latest
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export async function startBucket(name: string) {
  const root = await mkdtemp(join(tmpdir(), "igloo-gate-"));
  await mkdir(join(root, "data"));
  const port = await freePort();
  // Throwaway credentials for a server that only listens on this machine.
  const credentials = { accessKeyId: "local", secretAccessKey: "local-only-secret" };
  const child = spawn(
    process.env.VERSITYGW ?? "versitygw",
    ["--port", `127.0.0.1:${port}`, "posix", "--sidecar", join(root, "meta"), join(root, "data")],
    {
      env: {
        PATH: process.env.PATH,
        ROOT_ACCESS_KEY: credentials.accessKeyId,
        ROOT_SECRET_KEY: credentials.secretAccessKey,
      },
      stdio: "ignore",
    },
  );
  const failed = new Promise<never>((_, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`versitygw stopped (${code})`)));
  });
  failed.catch(() => {});
  await mkdir(join(root, "meta"));

  const endpoint = `http://127.0.0.1:${port}`;
  const s3 = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials });
  const ready = async () => {
    for (let i = 0; i < 100; i++) {
      if (
        await fetch(endpoint).then(
          () => true,
          () => false,
        )
      )
        return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("versitygw did not start");
  };
  await Promise.race([ready(), failed]);
  await s3.send(new CreateBucketCommand({ Bucket: name }));

  return {
    s3,
    name,
    endpoint,
    put: (Key: string, Body: string | Uint8Array) =>
      s3.send(new PutObjectCommand({ Bucket: name, Key, Body })),
    async stop() {
      child.kill();
      await rm(root, { recursive: true, force: true });
    },
  };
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
