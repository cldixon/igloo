/**
 * The first M0 test: share one private file through a Space and a gate.
 *
 *   node run.ts          everything except the slow expiry check
 *   node run.ts --wait   also waits for a removed member's credential to expire
 */
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { TestNetworkNoAppView } from "@atproto/dev-env";
import { getDid, getKey, getPds } from "@atproto/identity";
import { createSpaceCredential } from "@atproto/space";
import { Account, type Credential, credentialHeaders, readRecord, xrpc } from "./account.ts";
import { startBucket } from "./bucket.ts";
import { Gate, type Manifest, sha256 } from "./gate.ts";

const SPACE_TYPE = "dev.cldixon.igloo.dataset";
const DATASET = "dev.cldixon.igloo.dataset";
const VERSION = "dev.cldixon.igloo.version";
const LINK_SECONDS = 4;

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => "allowed",
    (err) => err.code || err.message,
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Two PDSes, so the owner and the readers are on different servers.
const network = await TestNetworkNoAppView.create({ extraPdses: 1 });
const [pdsA, pdsB] = [network.pds, network.extraPdses[0]!];
const bucket = await startBucket("private-data");
const stop: (() => Promise<unknown>)[] = [() => bucket.stop(), () => network.close()];

try {
  const owner = await Account.create(pdsA.url, "maya.test");
  const member = await Account.create(pdsB.url, "sam.test2");
  const stranger = await Account.create(pdsB.url, "lee.test2");

  const document = async (did: string, forceRefresh = false) => {
    const doc = await pdsA.ctx.idResolver.did.resolve(did, forceRefresh);
    if (!doc || getDid(doc) !== did) throw new Error(`cannot resolve ${did}`);
    return doc;
  };
  const resolve = async (did: string, forceRefresh: boolean) => {
    const doc = await document(did, forceRefresh);
    return { signingKey: getKey(doc)!, pds: getPds(doc)! };
  };

  // --- The owner publishes one private dataset.
  const file = Buffer.from("site,flow\nlake-powell,11240\nlake-mead,9871\n");
  const fileKey = `files/${sha256(file)}`;
  const manifest: Manifest = {
    files: [{ path: "flows.csv", key: fileKey, size: file.length, sha256: sha256(file) }],
  };
  const manifestBytes = JSON.stringify(manifest);
  const manifestKey = `manifests/${sha256(manifestBytes)}.json`;
  await bucket.put(fileKey, file);
  await bucket.put(manifestKey, manifestBytes);
  await bucket.put("files/unpublished.csv", "not,published\n");

  const createSpace = (who: Account, skey: string) =>
    who
      .call("com.atproto.space.createSpace", {
        body: {
          spaceType: SPACE_TYPE,
          skey,
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      })
      .then((r) => r.space as string);
  const putRecord = (space: string, collection: string, rkey: string, record: object) =>
    owner.call("com.atproto.space.putRecord", {
      body: { space, repo: owner.did, collection, rkey, record: { $type: collection, ...record } },
    });

  const eventsBefore = await pdsA.ctx.sequencer.curr();
  const space = await createSpace(owner, "usbr");
  check("a Space can be named after its dataset", space.endsWith(`/${SPACE_TYPE}/usbr`), space);

  const gate = new Gate({
    resolve,
    linkSeconds: LINK_SECONDS,
    connections: [
      {
        owner: owner.did,
        space,
        s3: bucket.s3,
        bucket: bucket.name,
        manifestKey,
        manifestSha256: sha256(manifestBytes),
      },
    ],
  });
  await gate.start();
  stop.unshift(() => gate.stop());

  await putRecord(space, VERSION, "1", {
    dataset: "usbr",
    manifest: { sha256: sha256(manifestBytes) },
  });
  await putRecord(space, DATASET, "self", { name: "usbr", latest: "1", locations: [gate.url] });
  await owner.call("com.atproto.memberspace.putMembers", {
    body: { space, members: [{ did: member.did, read: true, write: false }] },
  });

  // --- What each reader's client does.
  const ask = async (route: string, body: object, headers: Record<string, string> = {}) => {
    const res = await fetch(`${gate.url}/links/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ space, path: "flows.csv", ...body }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const askWithCredential = async (credential: Credential, body = {}, audience = gate.did) =>
    ask("credential", body, await credentialHeaders(credential, audience));
  const askWithDelegation = async (who: Account, body = {}) =>
    ask("delegation", { delegationToken: await who.delegationToken(space), ...body });

  console.log("\nA member can read");
  const credential = await member.credential(space, owner.pds);
  const kemKey = (await network.plc.getClient().getDocumentData(owner.did)).verificationMethods
    .atproto_kem!;
  const host = { did: owner.did, pds: owner.pds, kemKey };
  const dataset = await readRecord(host, credential, { space, collection: DATASET, rkey: "self" });
  const version = await readRecord(host, credential, {
    space,
    collection: VERSION,
    rkey: dataset.latest,
  });
  check("the member reads both records from another server", dataset.name === "usbr");
  check("the version names the manifest", version.manifest.sha256 === sha256(manifestBytes));

  const started = performance.now();
  const link = await askWithCredential(credential);
  const firstMs = Math.round(performance.now() - started);
  check("the gate accepts the member's credential", link.status === 200, `${firstMs} ms`);
  const bytes = Buffer.from(await (await fetch(link.body.url)).arrayBuffer());
  check("the file arrives and matches its hash", sha256(bytes) === link.body.sha256);
  const part = await fetch(link.body.url, { headers: { range: "bytes=0-8" } });
  check("part of the file can be read", part.status === 206 && (await part.text()) === "site,flow");
  const t = performance.now();
  const live = await askWithDelegation(member);
  check(
    "the gate accepts a one-time token, checked with the owner's PDS",
    live.status === 200,
    `${Math.round(performance.now() - t)} ms`,
  );
  check("the gate then knows who is reading", gate.readers.at(-1) === member.did);

  console.log("\nA stranger cannot, and learns nothing");
  const strangerAnswer = await codeOf(stranger.credential(space, owner.pds));
  const missing = space.replace(/usbr$/, "does-not-exist");
  const missingAnswer = await codeOf(stranger.credential(missing, owner.pds));
  check("the owner's PDS refuses a credential", strangerAnswer === "SpaceNotFound", strangerAnswer);
  check("a private Space and a missing one look the same", strangerAnswer === missingAnswer);
  check(
    "the gate refuses the stranger's one-time token",
    (await askWithDelegation(stranger)).status === 404,
  );
  const unknown = await ask("credential", { space: missing });
  const known = await ask("credential", {});
  check(
    "the gate's answer is the same for a private and a missing dataset",
    JSON.stringify(unknown) === JSON.stringify(known),
  );
  const repo = await xrpc(owner.pds, "com.atproto.repo.describeRepo", {
    query: { repo: owner.did },
  });
  check("the public repo does not mention the dataset", !JSON.stringify(repo).includes("igloo"));
  const eventsAfter = await pdsA.ctx.sequencer.curr();
  check(
    "nothing about the Space reaches the public event stream",
    eventsBefore === eventsAfter,
    `${eventsBefore} to ${eventsAfter}`,
  );

  console.log("\nPermission from anyone else is refused");
  const refuses = async (name: string, answer: Promise<{ status: number }>, reason: RegExp) => {
    const { status } = await answer;
    const why = gate.refusals.at(-1) ?? "";
    check(name, status === 404 && reason.test(why), why);
  };
  const theirSpace = await createSpace(stranger, "usbr");
  const theirs = await stranger.credential(theirSpace, stranger.pds);
  await refuses(
    "a real credential for another owner's Space",
    askWithCredential(theirs),
    /subject|owner/,
  );
  const forge = async (iss: string, sub: string, signer: Secp256k1Keypair): Promise<Credential> => {
    const key = await P256Keypair.create();
    const token = await createSpaceCredential({
      iss: iss as `did:${string}:${string}`,
      sub: sub as Parameters<typeof createSpaceCredential>[0]["sub"],
      keyId: key.did() as `did:${string}:${string}`,
      keypair: signer,
    });
    return { token, key, expiresAt: 0 };
  };
  const strangerKey = await pdsB.ctx.actorStore.keypair(stranger.did as `did:${string}:${string}`);
  await refuses(
    "the stranger issuing permission for the owner's Space",
    askWithCredential(await forge(stranger.did, space, strangerKey as Secp256k1Keypair)),
    /another owner/,
  );
  await refuses(
    "the stranger signing as the owner",
    askWithCredential(await forge(owner.did, space, strangerKey as Secp256k1Keypair)),
    /signature/,
  );
  const other = await createSpace(owner, "other");
  const otherCredential = await owner.credential(other, owner.pds);
  await refuses(
    "permission for the owner's other dataset",
    askWithCredential(otherCredential),
    /subject/,
  );
  await refuses(
    "a copied credential without its key",
    credentialHeaders(credential, gate.did, await P256Keypair.create()).then((headers) =>
      ask("credential", {}, headers),
    ),
    /signature/i,
  );
  await refuses(
    "a request that was made for the PDS",
    askWithCredential(credential, {}, owner.did),
    /another service/,
  );
  const used = await member.delegationToken(space);
  await ask("delegation", { delegationToken: used });
  await refuses(
    "a one-time token used twice",
    ask("delegation", { delegationToken: used }),
    /said no/,
  );

  console.log("\nOnly published files are served");
  for (const path of ["files/unpublished.csv", "../flows.csv", manifestKey, "", undefined]) {
    await refuses(
      `path ${JSON.stringify(path)}`,
      askWithCredential(credential, { path: path ?? null }),
      /manifest/,
    );
  }
  const bare = `${bucket.endpoint}/${bucket.name}`;
  check("the bucket refuses unsigned reads", (await fetch(`${bare}/${fileKey}`)).status === 403);
  check("the bucket refuses unsigned listing", (await fetch(`${bare}?list-type=2`)).status === 403);
  const fresh = (await askWithCredential(credential)).body.url as string;
  check(
    "a link cannot be edited to reach another file",
    (await fetch(fresh.replace(fileKey, "files/unpublished.csv"))).status === 403,
  );
  await sleep((LINK_SECONDS + 2) * 1000);
  check("a link stops working when it expires", (await fetch(fresh)).status === 403);

  console.log("\nRemoving the member");
  const kept = await member.credential(space, owner.pds);
  const removedAt = Date.now();
  await owner.call("com.atproto.memberspace.removeMembers", {
    body: { space, dids: [member.did] },
  });
  check(
    "they cannot get a new credential",
    (await codeOf(member.credential(space, owner.pds))) === "SpaceNotFound",
  );
  const viaToken = await askWithDelegation(member);
  check(
    "one-time tokens stop at once",
    viaToken.status === 404,
    `${Date.now() - removedAt} ms after removal`,
  );
  check(
    "a credential they already hold still works",
    (await askWithCredential(kept)).status === 200,
  );
  check(
    "that credential also still reads the records",
    (await codeOf(readRecord(host, kept, { space, collection: DATASET, rkey: "self" }))) ===
      "allowed",
  );
  console.log(`      it expires ${Math.round(kept.expiresAt - removedAt / 1000)} s after removal`);

  if (process.argv.includes("--wait")) {
    let lastAllowed = removedAt;
    while (Date.now() < (kept.expiresAt + 60) * 1000) {
      if ((await askWithCredential(kept)).status !== 200) break;
      lastAllowed = Date.now();
      await sleep(1000);
    }
    const seconds = Math.round((lastAllowed - removedAt) / 1000);
    check(
      "the credential stops working",
      seconds > 0 && seconds < 620,
      `last accepted ${seconds} s after removal`,
    );
    console.log(`      a link made at that moment adds its own lifetime (${LINK_SECONDS} s here)`);
  }

  await owner.call("com.atproto.space.deleteSpace", { body: { space: other } });
  const deleted = await codeOf(
    xrpc(owner.pds, "com.atproto.space.authorizeSpaceSync", {
      body: { space: other, credentialKey: (await P256Keypair.create()).did() },
    }),
  );
  console.log(`\nnote  a stranger asking about a deleted Space is told: ${deleted}`);
} finally {
  for (const fn of stop) await fn().catch(() => {});
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
