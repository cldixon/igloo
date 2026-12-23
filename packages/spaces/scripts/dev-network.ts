/**
 * A local AT Protocol network that stays up until it is killed: a PLC directory
 * and two real PDSes, with a dataset owner on the first and two readers on the
 * second. Prints one line of JSON (`NetworkInfo` in src/testing.ts) when ready.
 *
 *   node scripts/dev-network.ts
 *
 * Needs Node 22.22.3 or newer. It doesn't run under Bun, which lacks the
 * undici version that the PDS's outgoing requests check for.
 *
 * With `--stop-with-stdin` it also stops when its standard input closes, so it
 * can't outlive a test process that crashed.
 */
import type { NetworkAccount, NetworkInfo } from "../src/testing.ts";

// The test network needs AsyncDisposableStack, which Node has only from 24.
if (!("AsyncDisposableStack" in globalThis)) {
  // @ts-expect-error core-js has no types
  await import("core-js/actual/async-disposable-stack/index.js");
}
const { TestNetworkNoAppView } = await import("@atproto/dev-env");

const network = await TestNetworkNoAppView.create({
  extraPdses: 1,
  // Without an AppView, either PDS resolves the handles of both.
  pds: { bskyAppViewUrl: undefined, bskyAppViewDid: undefined },
});

const [first, second] = [network.pds, network.extraPdses[0]!];
const password = "local-only-password";

async function createAccount(pds: string, handle: string): Promise<NetworkAccount> {
  const res = await fetch(`${pds}/xrpc/com.atproto.server.createAccount`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, email: `${handle}@example.com`, password }),
  });
  if (!res.ok) throw new Error(`createAccount ${handle}: ${await res.text()}`);
  const { did, accessJwt, refreshJwt } = (await res.json()) as Record<string, string>;
  return { did: did!, handle, pds, password, accessJwt: accessJwt!, refreshJwt: refreshJwt! };
}

const info: NetworkInfo = {
  plcUrl: network.plc.url,
  handleResolver: first.url,
  pdses: [
    { url: first.url, handleDomain: ".test" },
    { url: second.url, handleDomain: ".test2" },
  ],
  accounts: {
    owner: await createAccount(first.url, "maya.test"),
    member: await createAccount(second.url, "sam.test2"),
    stranger: await createAccount(second.url, "lee.test2"),
  },
};
console.log(JSON.stringify(info));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // A PDS waits for idle connections. Nothing here is worth waiting long for.
  setTimeout(() => process.exit(0), 5000).unref();
  await network.close().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
if (process.argv.includes("--stop-with-stdin")) {
  process.stdin.on("end", stop).on("close", stop).resume();
}
