/**
 * The other end of `scripts/e2e-local.sh`: an instance that is claimed and has a publishing token,
 * its bucket, a second bucket that everyone can read, and an AT Protocol network of two servers,
 * all on this machine.
 *
 *   bun scripts/e2e-stack.ts <file>
 *
 * Writes how to reach everything to <file> as shell variables once it is up. The file has secrets
 * of the throwaway accounts, so put it in a private directory. Runs until it gets
 * a signal or the process that started it is gone, and leaves nothing behind.
 */
import { writeFile } from "node:fs/promises";
import { Browser, SETUP_CODE, startInstance, type TestInstance } from "../instance/test/support.ts";
import { startTestNetwork } from "../packages/spaces/src/testing.ts";
import { startS3Server } from "../packages/storage/src/testing.ts";

const file = process.argv[2];
if (!file) {
  console.error("usage: bun scripts/e2e-stack.ts <file>");
  process.exit(2);
}

// Whatever starts is stopped again, also when something after it fails.
const cleanUp: (() => unknown)[] = [];
let stopping = false;
async function stop(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  for (const end of cleanUp.reverse()) {
    await Promise.resolve(end()).catch((error: unknown) => console.error(error));
  }
  process.exit(code);
}
process.on("SIGINT", () => void stop(130));
process.on("SIGTERM", () => void stop(0));
// If whoever started this is killed, it gets another parent.
const parent = process.ppid;
setInterval(() => process.ppid !== parent && void stop(0), 1000);

try {
  const network = await startTestNetwork();
  cleanUp.push(network.stop);
  const s3 = await startS3Server();
  cleanUp.push(s3.stop);
  const { owner, member, stranger } = network;
  const bucket = await s3.createBucket(owner.did);
  const mirror = await s3.createBucket(owner.did);

  // What a provider's "public bucket" setting does: plain GET, also of parts.
  const publicMirror = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
      if (!key || !(await mirror.store.exists(key))) return new Response(null, { status: 404 });
      const link = await mirror.store.signGet(key, { expiresIn: 60 });
      const range = request.headers.get("range");
      return fetch(link, { headers: range ? { range } : {} });
    },
  });
  cleanUp.push(() => publicMirror.stop(true));

  const instance: TestInstance = await startInstance(network, bucket.env);
  cleanUp.push(() => instance.remove());
  const browser = new Browser(instance.url);
  await browser.signIn(owner, SETUP_CODE);
  const token = async (name: string, actions: string[]): Promise<string> =>
    (await browser.post("/tokens", { name, datasets: ["*"], actions })).secret;

  const variables = {
    INSTANCE: instance.url,
    TOKEN: await token("e2e", ["publish", "share", "read"]),
    OWNER: owner.handle,
    OWNER_DID: owner.did,
    MEMBER: member.handle,
    MEMBER_PASSWORD: member.password,
    STRANGER: stranger.handle,
    STRANGER_PASSWORD: stranger.password,
    PLC_URL: network.plcUrl,
    HANDLE_RESOLVER: network.handleResolver,
    S3_ENDPOINT: s3.endpoint,
    S3_REGION: s3.region,
    BUCKET: bucket.bucket,
    BUCKET_KEY_ID: bucket.credentials.accessKeyId,
    BUCKET_SECRET: bucket.credentials.secretAccessKey,
    MIRROR_BUCKET: mirror.bucket,
    MIRROR_KEY_ID: mirror.credentials.accessKeyId,
    MIRROR_SECRET: mirror.credentials.secretAccessKey,
    MIRROR_URL: `http://127.0.0.1:${publicMirror.port}`,
    // Last: whoever waits for the file waits for this.
    READY: "1",
  };
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const lines = Object.entries(variables).map(([name, value]) => `STACK_${name}=${quote(value)}\n`);
  await writeFile(file, lines.join(""), { mode: 0o600 });
  console.log("the stack is up");
} catch (error) {
  console.error(error);
  await stop(1);
}
