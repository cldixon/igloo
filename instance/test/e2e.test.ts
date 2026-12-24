/** The whole journey on the server a container runs, with an S3 bucket. */
import { startS3Server } from "@igloo/storage/testing";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { journey } from "./journey.ts";
import { freePort, startInstance } from "./support.ts";

journey(async (network) => {
  const port = String(await freePort());
  const url = `http://127.0.0.1:${port}`;
  const s3 = await startS3Server({ corsAllowOrigin: url });
  const { did } = network.owner;
  const { bucket, env, storage, store } = await s3.createBucket(did);
  let server = await startInstance(network, { ...env, PORT: port, IGLOO_PUBLIC_URL: url });
  return {
    url,
    bucketName: bucket,
    put: (key, text) => store.put(key, text),
    exists: (key) => store.exists(key),
    async keys(prefix = "") {
      const lister = (await storage.listerForOwner(did))!;
      return (await lister.list(prefix)).objects.map((object) => object.key);
    },
    async settle() {
      await server.instance.background.idle();
      await server.instance.gateLog.flush();
    },
    async database() {
      await server.instance.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
      return Buffer.from(await Bun.file(join(server.dataDir, "igloo.sqlite")).bytes());
    },
    async loseDatabase() {
      await server.stop();
      await rm(server.dataDir, { recursive: true });
      server = await server.restart();
    },
    async stop() {
      await server.remove();
      await s3.stop();
    },
  };
});
