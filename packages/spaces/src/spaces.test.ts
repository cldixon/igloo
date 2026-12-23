/** Runs against two real PDSes on this machine. Needs `node` on PATH (see testing.ts). */
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { ScopePermissionsTransition } from "@atproto/oauth-scopes";
import { createDelegationToken, spaceHostAud } from "@atproto/space";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  addMembers,
  checkDelegation,
  createDatasetSpace,
  DATASET_NSID,
  deleteDatasetSpace,
  deleteSpaceRecord,
  type DelegationResult,
  getDelegationToken,
  getSpaceCredential,
  getSpaceRecord,
  listMembers,
  listSpaceRecords,
  type PdsCall,
  putSpaceRecord,
  readSpaceRecordAsMember,
  removeMembers,
  SPACE_OWNER_SCOPE,
  SPACE_READER_SCOPE,
  SPACE_TYPE,
  type SpaceCredential,
  spaceUri,
  supportsSpaces,
  VERSION_NSID,
} from "./index.ts";
import {
  type ResolvedDid,
  startTestNetwork,
  type TestAccount,
  type TestNetwork,
} from "./testing.ts";

type Did = `did:${string}:${string}`;
type SpaceString = Parameters<typeof createDelegationToken>[0]["sub"];

const SECRET_SLUG = "quarterly-secret";
const DATASET = { name: SECRET_SLUG, latest: { version: 1 } };
const VERSION = {
  dataset: SECRET_SLUG,
  version: 1,
  manifest: { sha256: "ab".repeat(32), size: 9 },
};

let network: TestNetwork;
let owner: TestAccount;
let member: TestAccount;
let stranger: TestAccount;
let ownerDoc: ResolvedDid;
let space: string;

/** The error name a call fails with, or "allowed". */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => "allowed",
    (e) => e.error ?? String(e),
  );

/** What the gate does with one token. */
const check = (delegationToken: unknown, overrides = {}): Promise<DelegationResult> =>
  checkDelegation({
    ownerDid: owner.did,
    ownerPds: ownerDoc.pds,
    space,
    delegationToken,
    ...overrides,
  });

const credentialFor = (who: TestAccount, of = space): Promise<SpaceCredential> =>
  getSpaceCredential({ call: who.call, space: of, ownerPds: ownerDoc.pds });

const readAs = (credential: SpaceCredential, collection: string, rkey: string) =>
  readSpaceRecordAsMember({
    credential,
    ownerPds: ownerDoc.pds,
    ownerKemKey: ownerDoc.kemKey!,
    collection,
    rkey,
  });

beforeAll(async () => {
  network = await startTestNetwork();
  ({ owner, member, stranger } = network);
  ownerDoc = await network.resolveDid(owner.did);
  space = await createDatasetSpace(owner.call, owner.did, SECRET_SLUG);
  await putSpaceRecord(owner.call, space, VERSION_NSID, `${SECRET_SLUG}:1`, VERSION);
  await putSpaceRecord(owner.call, space, DATASET_NSID, SECRET_SLUG, DATASET);
  await addMembers(owner.call, space, [member.did]);
}, 90_000);

afterAll(() => network?.stop(), 15_000);

describe("the owner", () => {
  test("gets a Space named after the dataset, at an address anyone can build", () => {
    expect(space).toBe(`at:space/${owner.did}/${SPACE_TYPE}/${SECRET_SLUG}`);
    expect(space).toBe(spaceUri(owner.did, SECRET_SLUG));
    expect(() => spaceUri(owner.did, "Not/A Slug")).toThrow();
    expect(() => spaceUri("maya.test", "usbr")).toThrow();
  });

  test("can create the same Space again without losing its members", async () => {
    expect(await createDatasetSpace(owner.call, owner.did, SECRET_SLUG)).toBe(space);
    expect((await listMembers(owner.call, space)).map((m) => m.did)).toEqual([member.did]);
  });

  test("is told when an existing Space has looser rules", async () => {
    await owner.call("com.atproto.space.createSpace", {
      body: {
        spaceType: SPACE_TYPE,
        skey: "open",
        policy: { $type: "com.atproto.memberspace.policy", publicRead: true },
      },
    });
    expect(await outcome(createDatasetSpace(owner.call, owner.did, "open"))).toBe(
      "SpacePolicyMismatch",
    );
  });

  test("can write, read, list and delete records", async () => {
    const records = await createDatasetSpace(owner.call, owner.did, "records");
    for (let n = 1; n <= 103; n++) {
      await putSpaceRecord(owner.call, records, VERSION_NSID, `records:${n}`, { version: n });
    }
    await putSpaceRecord(owner.call, records, DATASET_NSID, "records", { name: "old" });
    await putSpaceRecord(owner.call, records, DATASET_NSID, "records", { name: "new" });

    const found = await getSpaceRecord(owner.call, records, DATASET_NSID, "records");
    expect(found?.value).toEqual({ $type: DATASET_NSID, name: "new" });
    const versions = await listSpaceRecords(owner.call, records, VERSION_NSID);
    expect(new Set(versions.map((r) => r.value.version)).size).toBe(103);
    expect(await listSpaceRecords(owner.call, records)).toHaveLength(104);

    await deleteSpaceRecord(owner.call, records, DATASET_NSID, "records");
    await deleteSpaceRecord(owner.call, records, DATASET_NSID, "records");
    expect(await getSpaceRecord(owner.call, records, DATASET_NSID, "records")).toBeNull();
  }, 60_000);

  test("can add and remove more people than fit in one call", async () => {
    const many = await createDatasetSpace(owner.call, owner.did, "many");
    const base32 = "234567abcdefghijklmnopqrstuvwxyz"; // Sorted, as the PDS lists them.
    const dids = Array.from(
      { length: 150 },
      (_, i) => `did:plc:${"a".repeat(22)}${base32[i >> 5]}${base32[i & 31]}`,
    );
    await addMembers(owner.call, many, [...dids, dids[0]!]);
    const members = await listMembers(owner.call, many);
    expect(members).toHaveLength(150);
    expect(members[0]).toEqual({ did: dids[0]!, read: true, write: false });
    await removeMembers(owner.call, many, [...dids.slice(1), stranger.did]);
    expect((await listMembers(owner.call, many)).map((m) => m.did)).toEqual([dids[0]!]);
  });
});

describe("a member", () => {
  test("reads the records from another server", async () => {
    expect(member.pds).not.toBe(owner.pds);
    const credential = await credentialFor(member);
    const dataset = await readAs(credential, DATASET_NSID, SECRET_SLUG);
    expect(dataset.value).toEqual({ $type: DATASET_NSID, ...DATASET });
    const version = await readAs(credential, VERSION_NSID, `${SECRET_SLUG}:1`);
    expect(version.value).toEqual({ $type: VERSION_NSID, ...VERSION });
    expect(await outcome(readAs(credential, DATASET_NSID, "nope"))).toBe("RecordNotFound");
  });

  test("is let through by the gate, which learns who they are", async () => {
    const token = await getDelegationToken(member.call, space);
    expect(await check(token)).toEqual({ ok: true, reader: member.did });
  });

  test("cannot use a credential without its key", async () => {
    const credential = await credentialFor(member);
    const copied = { ...credential, key: await P256Keypair.create() };
    expect(await outcome(readAs(copied, DATASET_NSID, SECRET_SLUG))).not.toBe("allowed");
  });

  test("notices an answer that does not come from the owner's key", async () => {
    const credential = await credentialFor(member);
    const read = readSpaceRecordAsMember({
      credential,
      ownerPds: ownerDoc.pds,
      ownerKemKey: (await P256Keypair.create()).did(),
      collection: DATASET_NSID,
      rkey: SECRET_SLUG,
    });
    await expect(read).rejects.toThrow();
  });
});

test("the owner is let through by their own gate", async () => {
  const token = await getDelegationToken(owner.call, space);
  expect(await check(token)).toEqual({ ok: true, reader: owner.did });
});

describe("a stranger", () => {
  test("is refused, and cannot tell a private dataset from a missing one", async () => {
    const missing = spaceUri(owner.did, "does-not-exist");
    const errors = await Promise.all(
      [space, missing].map((s) => credentialFor(stranger, s).catch((e) => e)),
    );
    expect(errors[0].error).toBe("SpaceNotFound");
    expect(errors[0].status).toBe(errors[1].status);
    expect(errors[0].message).toBe(errors[1].message);

    const refused = { ok: false, reason: "Refused", code: "SpaceNotFound" } as const;
    expect(await check(await getDelegationToken(stranger.call, space))).toEqual(refused);
    const token = await getDelegationToken(stranger.call, missing);
    expect(await check(token, { space: missing })).toEqual(refused);
  });

  test("cannot read or change the Space with their own session", async () => {
    expect(await outcome(listMembers(stranger.call, space))).not.toBe("allowed");
    expect(await outcome(addMembers(stranger.call, space, [stranger.did]))).not.toBe("allowed");
    expect(await outcome(listSpaceRecords(stranger.call, space))).not.toBe("allowed");
  });
});

describe("the gate refuses", () => {
  test("a token used twice", async () => {
    const token = await getDelegationToken(member.call, space);
    expect((await check(token)).ok).toBe(true);
    expect(await check(token)).toEqual({
      ok: false,
      reason: "Refused",
      code: "InvalidDelegationToken",
    });
  });

  test("a token for another owner's Space, without passing it on", async () => {
    const theirs = await createDatasetSpace(stranger.call, stranger.did, SECRET_SLUG);
    const token = await getDelegationToken(stranger.call, theirs);
    let sent = 0;
    const counting = { fetch: () => (sent++, Promise.reject(new Error("no"))) };
    const wrong = { ok: false, reason: "WrongSpace" } as const;
    expect(await check(token, counting)).toEqual(wrong);
    expect(await check(token, { ...counting, space: theirs })).toEqual(wrong);
    expect(await check(token, { ...counting, space: "nonsense" })).toEqual(wrong);
    expect(sent).toBe(0);
  });

  test("a member's token for the owner's other dataset", async () => {
    const other = await createDatasetSpace(owner.call, owner.did, "other");
    const token = await getDelegationToken(member.call, other);
    expect(await check(token)).toEqual({ ok: false, reason: "WrongSpace" });
    expect(await check(token, { space: other })).toMatchObject({ code: "SpaceNotFound" });
  });

  test("a token the member did not sign, or that has expired", async () => {
    const forge = (iss: string, expiresInSec?: number) =>
      Secp256k1Keypair.create().then((keypair) =>
        createDelegationToken({
          iss: iss as Did,
          sub: space as SpaceString,
          aud: spaceHostAud(owner.did as Did),
          keypair,
          expiresInSec,
        }),
      );
    const refused = { ok: false, reason: "Refused", code: "InvalidDelegationToken" } as const;
    expect(await check(await forge(member.did))).toEqual(refused);
    expect(await check(await forge(owner.did))).toEqual(refused);
    expect(await check(await forge(member.did, -60))).toEqual(refused);
    expect(await check(await forge("did:plc:doesnotexist234567234567"))).toMatchObject({
      ok: false,
    });

    const real = await getDelegationToken(member.call, space);
    const [head, body, signature] = real.split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(body, "base64url").toString());
    const edited = Buffer.from(JSON.stringify({ ...claims, iss: owner.did })).toString("base64url");
    expect(await check(`${head}.${edited}.${signature}`)).toEqual(refused);
  });

  test("garbage, without sending it anywhere", async () => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const { token: credential } = await credentialFor(member);
    let sent = 0;
    const counting = { fetch: () => (sent++, Promise.reject(new Error("no"))) };
    for (const garbage of [
      undefined,
      null,
      42,
      {},
      [],
      "",
      "a.b.c",
      "..",
      "a.b.c\n",
      `${part(null)}.${part(null)}.x`,
      `${part({ typ: "atproto-space-delegation+jwt" })}.${part({ iss: {} })}.x`,
      "x".repeat(1_000_000),
      owner.accessJwt,
      credential,
    ]) {
      expect(await check(garbage, counting)).toEqual({ ok: false, reason: "BadToken" });
    }
    expect(sent).toBe(0);
  });

  test("everyone when the owner's PDS is down, slow or talking nonsense", async () => {
    const token = await getDelegationToken(member.call, space);
    const unavailable = { ok: false, reason: "Unavailable" };
    expect(await check(token, { ownerPds: "http://127.0.0.1:1" })).toMatchObject(unavailable);
    expect(await check(token, { ownerPds: "not a url" })).toMatchObject(unavailable);

    const answers: Record<string, () => Response | Promise<Response>> = {
      slow: () => new Promise<Response>((done) => setTimeout(done, 3000, new Response("{}"))),
      html: () => new Response("<h1>Welcome</h1>"),
      empty: () => new Response(null, { status: 200 }),
      fakeYes: () => Response.json({ credential: "yes" }),
      redirect: () => Response.redirect(ownerDoc.pds, 307),
      failing: () => Response.json({ error: "InternalServerError" }, { status: 500 }),
      busy: () => Response.json({ error: "RateLimitExceeded" }, { status: 429 }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => answer() });
      const result = await check(token, { ownerPds: server.url.href, timeoutMs: 500 });
      expect({ name, ...result }).toMatchObject({ name, ...unavailable });
    }
    // None of that used the token up.
    expect((await check(token)).ok).toBe(true);
  });

  test("without repeating the token", async () => {
    const token = await getDelegationToken(stranger.call, space);
    expect(JSON.stringify(await check(token))).not.toContain(token.split(".")[2]!);
  });
});

test("removing a member stops new permission at once, but not a credential they hold", async () => {
  const shared = await createDatasetSpace(owner.call, owner.did, "removal");
  await putSpaceRecord(owner.call, shared, DATASET_NSID, "removal", { name: "removal" });
  await addMembers(owner.call, shared, [member.did]);
  const held = await credentialFor(member, shared);
  const unused = await getDelegationToken(member.call, shared);

  await removeMembers(owner.call, shared, [member.did]);
  const removedAt = Date.now();

  // Even a token made before the removal.
  expect(await check(unused, { space: shared })).toMatchObject({ code: "SpaceNotFound" });
  const fresh = await getDelegationToken(member.call, shared);
  expect(await check(fresh, { space: shared })).toMatchObject({ code: "SpaceNotFound" });
  expect(await outcome(credentialFor(member, shared))).toBe("SpaceNotFound");

  expect((await readAs(held, DATASET_NSID, "removal")).value.name).toBe("removal");
  const seconds = (held.expiresAt.getTime() - removedAt) / 1000;
  expect(seconds).toBeGreaterThan(590);
  expect(seconds).toBeLessThanOrEqual(600);
});

test("deleting a Space tells anyone who names it, and its name can be used again", async () => {
  const gone = await createDatasetSpace(owner.call, owner.did, "gone");
  await putSpaceRecord(owner.call, gone, DATASET_NSID, "gone", { name: "gone" });
  await addMembers(owner.call, gone, [member.did]);
  const held = await credentialFor(member, gone);
  await deleteDatasetSpace(owner.call, gone);
  await deleteDatasetSpace(owner.call, gone);
  await deleteDatasetSpace(owner.call, spaceUri(owner.did, "never-existed"));

  // Unlike a missing Space, which gives SpaceNotFound: the gate must hide this.
  expect(await outcome(credentialFor(stranger, gone))).toBe("SpaceDeleted");
  const token = await getDelegationToken(member.call, gone);
  expect(await check(token, { space: gone })).toMatchObject({ code: "SpaceDeleted" });
  expect(await outcome(readAs(held, DATASET_NSID, "gone"))).toBe("RecordNotFound");

  await createDatasetSpace(owner.call, owner.did, "gone");
  expect(await listMembers(owner.call, gone)).toEqual([]);
  expect(await listSpaceRecords(owner.call, gone)).toEqual([]);
  expect(await outcome(credentialFor(member, gone))).toBe("SpaceNotFound");
});

test("nothing reaches the owner's public repo or the event stream", async () => {
  // A public record, written last, shows when the stream has caught up.
  await owner.call("com.atproto.repo.putRecord", {
    body: {
      repo: owner.did,
      collection: "com.example.marker",
      rkey: "public-marker",
      record: { $type: "com.example.marker" },
    },
  });
  const events = await new Promise<string>((resolve, reject) => {
    const url = `${owner.pds.replace("http", "ws")}/xrpc/com.atproto.sync.subscribeRepos?cursor=0`;
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    let seen = "";
    const timer = setTimeout(() => reject(new Error("The marker never arrived")), 10_000);
    socket.onerror = () => reject(new Error("The event stream failed"));
    socket.onmessage = ({ data }) => {
      seen += Buffer.from(data as ArrayBuffer).toString("latin1");
      if (!seen.includes("public-marker")) return;
      clearTimeout(timer);
      socket.close();
      resolve(seen);
    };
  });
  const get = async (method: string, query: Record<string, string>) => {
    const res = await fetch(`${owner.pds}/xrpc/${method}?${new URLSearchParams(query)}`);
    expect(res.status).toBe(200);
    return Buffer.from(await res.arrayBuffer()).toString("latin1");
  };
  const repo = await get("com.atproto.sync.getRepo", { did: owner.did });
  const description = await get("com.atproto.repo.describeRepo", { repo: owner.did });
  expect(repo).toContain("public-marker");
  expect(description).toContain("com.example.marker");
  for (const text of [events, repo, description]) {
    expect(text).not.toContain(SECRET_SLUG);
    expect(text).not.toContain(SPACE_TYPE);
  }
});

describe("supportsSpaces", () => {
  test("recognises a PDS that has them", async () => {
    expect(await supportsSpaces(owner.pds)).toBe(true);
  });

  test("recognises one that does not", async () => {
    // The first is what a real PDS says about a method it doesn't know.
    const real = await fetch(`${owner.pds}/xrpc/com.atproto.space.notAMethod`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const answers = [
      { status: real.status, body: await real.text() },
      { status: 501, body: '{"error":"MethodNotImplemented"}' },
      { status: 404, body: "Not found" },
      { status: 200, body: "<h1>Hello</h1>" },
    ];
    for (const { status, body } of answers) {
      using server = Bun.serve({ port: 0, fetch: () => new Response(body, { status }) });
      expect(await supportsSpaces(server.url.href)).toBe(false);
    }
  });

  test("does not call an outage a missing feature", async () => {
    using server = Bun.serve({ port: 0, fetch: () => new Response("", { status: 503 }) });
    expect(await outcome(supportsSpaces(server.url.href))).not.toBe("allowed");
    expect(await outcome(supportsSpaces("http://127.0.0.1:1"))).not.toBe("allowed");
  });
});

describe("OAuth permissions", () => {
  // As the PDS does when it issues a token: `self` becomes the account's DID.
  const grant = (scope: string, did: string) =>
    new ScopePermissionsTransition(
      scope.includes("authority=") ? scope : `${scope}&authority=${did}`,
    );

  test("the instance's cover the owner's own Spaces and nothing more", () => {
    const scope = grant(SPACE_OWNER_SCOPE, owner.did);
    for (const manage of ["create", "update", "delete"] as const) {
      expect(scope.allowsSpace(space as SpaceString, { manage })).toBe(true);
    }
    for (const collection of [DATASET_NSID, VERSION_NSID] as const) {
      for (const action of ["create", "update", "delete"] as const) {
        expect(scope.allowsSpace(space as SpaceString, { action, collection })).toBe(true);
      }
    }
    expect(scope.allowsSpace(space as SpaceString, { action: "read" })).toBe(true);
    const theirs = spaceUri(member.did, "x") as SpaceString;
    expect(scope.allowsSpace(theirs, { action: "read" })).toBe(false);
  });

  test("a reader's cover reading anyone's and nothing more", () => {
    const scope = grant(SPACE_READER_SCOPE, member.did);
    expect(scope.allowsSpace(space as SpaceString, { action: "read" })).toBe(true);
    expect(scope.allowsSpace(space as SpaceString, { manage: "update" })).toBe(false);
    const write = { action: "create", collection: DATASET_NSID } as const;
    expect(scope.allowsSpace(space as SpaceString, write)).toBe(false);
  });

  test("the old catch-all scope covers none of it", () => {
    const scope = new ScopePermissionsTransition("atproto transition:generic");
    expect(scope.allowsSpace(space as SpaceString, { action: "read" })).toBe(false);
  });
});

test("app passwords cannot use Spaces", async () => {
  const { password } = (await member.call("com.atproto.server.createAppPassword", {
    body: { name: "igloo-test", privileged: true },
  })) as { password: string };
  const res = await fetch(`${member.pds}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier: member.handle, password }),
  });
  const { accessJwt } = (await res.json()) as { accessJwt: string };
  const { passwordFetch, pdsCall } = await import("./index.ts");
  const call: PdsCall = pdsCall(passwordFetch(member.pds, accessJwt));
  expect(await outcome(getDelegationToken(call, space))).toBe("InvalidToken");
});

test("either server resolves every handle", async () => {
  expect(await network.resolveHandle(owner.handle)).toBe(owner.did);
  expect(await network.resolveHandle(member.handle)).toBe(member.did);
  const extra = await network.createAccount("ana", network.pdses[1]);
  expect((await network.resolveDid(extra.did)).handle).toBe("ana.test2");
});
