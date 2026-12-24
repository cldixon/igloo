/**
 * The gate's rules (docs/spec/format.md, section 4), each shown with two owners
 * who have a bucket and a PDS account each, on a server that holds both.
 */
import {
  blobKey,
  manifestKey,
  manifestSha256,
  NSID,
  outboardKey,
  outboardSize,
  serializeManifest,
  spaceUri,
  summarizeVersion,
  type ManifestFile,
} from "@igloo/lexicon";
import {
  gateDatasetResponse,
  gateInfo,
  linksResponse,
  MAX_LINKS_BODY_BYTES,
  type LinksResponse,
} from "@igloo/lexicon/api";
import {
  addMembers,
  checkDelegation,
  createDatasetSpace,
  getDelegationToken,
  removeMembers,
} from "@igloo/spaces";
import { startTestNetwork, type TestAccount, type TestNetwork } from "@igloo/spaces/testing";
import { createStorage, staticConnections } from "@igloo/storage";
import { s3Opener, staticCredentials } from "@igloo/storage/s3";
import { startS3Server, type TestBucket, type TestS3Server } from "@igloo/storage/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  createGate,
  type GateDecision,
  type GateDeps,
  type PublishedDataset,
  type PublishedRecords,
} from "./index.ts";
import { ManifestCache } from "./manifests.ts";

type Owner = { account: TestAccount; bucket: TestBucket };

let network: TestNetwork;
let s3: TestS3Server;
let alice: Owner;
let bob: Owner;
let deps: GateDeps;
let gate: ReturnType<typeof createGate>;
let log: GateDecision[];
let asked: { ownerPds: string; space: string }[];
/** Datasets whose records were read. */
let loaded: string[];
const published = new Map<string, Omit<PublishedDataset, "load"> & PublishedRecords>();

const bytesOf = (text: string) => new TextEncoder().encode(text);
const NOT_FOUND = '{"error":"NotFound"}';

/** Put files in an owner's bucket and publish them as the next version. */
async function publish(
  { account, bucket }: Owner,
  slug: string,
  contents: Record<string, string>,
  { isPrivate = false, change = (f: ManifestFile) => f } = {},
) {
  const files: ManifestFile[] = [];
  for (const [path, text] of Object.entries(contents)) {
    const sha256 = await manifestSha256(bytesOf(text));
    await bucket.store.put(blobKey(sha256), bytesOf(text));
    files.push(change({ path, key: blobKey(sha256), size: bytesOf(text).length, sha256 }));
  }
  const id = `${account.did}/${slug}`;
  const existing = published.get(id);
  const version = (existing?.versions[0]?.version ?? 0) + 1;
  const createdAt = "2026-12-23T00:00:00Z";
  const manifest = {
    igloo: 1,
    owner: account.did,
    dataset: slug,
    version,
    createdAt,
    files,
  } as const;
  const bytes = serializeManifest({ ...manifest, files });
  const ref = { sha256: await manifestSha256(bytes), size: bytes.length };
  await bucket.store.put(manifestKey(ref.sha256), bytes);
  published.set(id, {
    private: isPrivate,
    ...(isPrivate && { space: spaceUri(account.did, slug) }),
    record: {
      $type: NSID.dataset,
      name: slug,
      locations: [{ type: "gate", url: "https://gate.example.com" }],
      latest: { version, manifest: ref, createdAt },
      createdAt,
    },
    versions: [
      {
        version,
        manifest: ref,
        record: {
          $type: NSID.version,
          dataset: slug,
          version,
          manifest: ref,
          ...summarizeVersion({ ...manifest, files }),
          createdAt,
        },
      },
      ...(existing?.versions ?? []),
    ],
  });
  return ref;
}

const post = (body: unknown, on = gate) =>
  on.request("/igloo/v1/links", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function links(body: unknown): Promise<LinksResponse> {
  const res = await post(body);
  expect(res.status).toBe(200);
  return linksResponse.parse(await res.json());
}

/** A refusal is the same to the byte, headers included. */
async function expectRefused(res: Response) {
  expect(await res.text()).toBe(NOT_FOUND);
  expect(res.status).toBe(404);
  expect(Object.fromEntries(res.headers)).toEqual({
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
    "content-type": "application/json",
    "x-content-type-options": "nosniff",
  });
}

const token = (reader: TestAccount, owner: Owner, slug = "secrets") =>
  getDelegationToken(reader.call, spaceUri(owner.account.did, slug));

beforeAll(async () => {
  [network, s3] = await Promise.all([startTestNetwork(), startS3Server()]);
  const second = await network.createAccount("bob", network.pdses[1]);
  alice = { account: network.owner, bucket: await s3.createBucket(network.owner.did) };
  bob = { account: second, bucket: await s3.createBucket(second.did) };
  for (const owner of [alice, bob]) {
    const { did, handle, call } = owner.account;
    // The same names on both sides, so a mix-up would show.
    await publish(owner, "rivers", { "a.csv": `v1 of ${handle}` });
    await publish(owner, "rivers", { "a.csv": `v2 of ${handle}`, "deep/b é.csv": "0123456789" });
    await publish(owner, "secrets", { "s.csv": `secret of ${handle}` }, { isPrivate: true });
    await createDatasetSpace(call, did, "secrets");
  }
  // Sam may read Alice's private dataset and not Bob's; Lee neither.
  await addMembers(alice.account.call, spaceUri(alice.account.did, "secrets"), [
    network.member.did,
  ]);
}, 120_000);
afterAll(async () => {
  await Promise.all([network?.stop(), s3?.stop()]);
}, 20_000);

beforeEach(() => {
  log = [];
  asked = [];
  loaded = [];
  const connection = (o: Owner) => ({ ...o.bucket.connection, id: o.account.did });
  const storage = createStorage(
    staticConnections([connection(alice), connection(bob)]),
    s3Opener(
      staticCredentials({
        [alice.account.did]: alice.bucket.credentials,
        [bob.account.did]: bob.bucket.credentials,
      }),
    ),
  );
  deps = {
    published: async (owner, dataset) => {
      const found = published.get(`${owner}/${dataset}`);
      if (!found) return null;
      const { record, versions, ...rest } = found;
      return {
        ...rest,
        load: async () => {
          loaded.push(dataset);
          return { record, versions };
        },
      };
    },
    readers: storage.readers,
    resolvePds: async (did) => (await network.resolveDid(did)).pds,
    checkDelegation: (request) => {
      asked.push({ ownerPds: request.ownerPds, space: request.space });
      return checkDelegation(request);
    },
    info: async () => ({ igloo: 1, software: "0.0.0", mode: "multi", uploads: false }),
    log: (decision) => log.push(decision),
    linkSeconds: 300,
    stream: false,
  };
  gate = createGate(deps);
});

test("GET /info", async () => {
  const res = await gate.request("/igloo/v1/info");
  expect(gateInfo.parse(await res.json())).toEqual({
    igloo: 1,
    software: "0.0.0",
    mode: "multi",
    uploads: false,
  });
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
});

test("other sites may ask, without credentials", async () => {
  const res = await gate.request("/igloo/v1/links", { method: "OPTIONS" });
  expect(res.status).toBe(204);
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(res.headers.get("access-control-allow-headers")).toContain("content-type");
  expect(res.headers.has("access-control-allow-credentials")).toBe(false);
});

describe("links to a public dataset", () => {
  test("all files of the latest version, and they work", async () => {
    const { did, handle } = alice.account;
    const answer = await links({ owner: did, dataset: "rivers", files: "*" });
    expect(answer.version.version).toBe(2);
    expect(answer.dataset.name).toBe("rivers");
    expect(answer.truncated).toBeUndefined();
    expect(answer.files.map((f) => f.path)).toEqual(["a.csv", "deep/b é.csv"]);
    expect(await (await fetch(answer.files[0]!.url)).text()).toBe(`v2 of ${handle}`);
    const manifest = new Uint8Array(await (await fetch(answer.manifest.url)).arrayBuffer());
    expect(await manifestSha256(manifest)).toBe(answer.manifest.sha256);
    expect(answer.manifest.size).toBe(manifest.length);
  });

  test("some files, or none, in the order asked for", async () => {
    const owner = alice.account.did;
    const some = await links({ owner, dataset: "rivers", files: ["deep/b é.csv", "a.csv"] });
    expect(some.files.map((f) => f.path)).toEqual(["deep/b é.csv", "a.csv"]);
    expect((await links({ owner, dataset: "rivers", files: [] })).files).toEqual([]);
  });

  test("an older version, by number or manifest; the manifest wins", async () => {
    const owner = alice.account.did;
    const [v2, v1] = published.get(`${owner}/rivers`)!.versions;
    const ask = async (which: object) =>
      (await links({ owner, dataset: "rivers", files: [], ...which })).version.version;
    expect(await ask({ version: 1 })).toBe(1);
    expect(await ask({ manifest: v1!.manifest.sha256 })).toBe(1);
    expect(await ask({ manifest: v2!.manifest.sha256, version: 1 })).toBe(2);
  });

  test("outboards when asked for, and only ones that can be right", async () => {
    const big = "x".repeat(200_000);
    const blake3 = "b".repeat(64);
    const size = outboardSize(big.length);
    const outboard = (bytes: number) => ({ key: outboardKey(blake3), size: bytes });
    for (const [slug, bytes, usable] of [
      ["with-outboard", size, true],
      ["bad-outboard", size + 64, false],
    ] as const) {
      await publish(
        alice,
        slug,
        { "big.csv": big },
        {
          change: (f) => ({ ...f, blake3, outboard: outboard(bytes) }),
        },
      );
      const request = { owner: alice.account.did, dataset: slug, files: "*" };
      const without = await links(request);
      expect(without.files[0]).not.toHaveProperty("outboardUrl");
      const answer = await links({ ...request, outboards: true });
      expect(!!answer.files[0]!.outboardUrl).toBe(usable);
    }
  });

  test("more than 10,000 files are cut, and the rest can be asked for by path", async () => {
    const text = "same bytes";
    const sha256 = await manifestSha256(bytesOf(text));
    await publish(
      alice,
      "many",
      { "00000.csv": text },
      {
        change: (f) => f,
      },
    );
    const base = { key: blobKey(sha256), size: text.length, sha256 };
    const files = Array.from({ length: 10_001 }, (_, i) => ({
      path: `${String(i).padStart(5, "0")}.csv`,
      ...base,
    }));
    const { did } = alice.account;
    const bytes = serializeManifest({
      igloo: 1,
      owner: did,
      dataset: "many",
      version: 1,
      createdAt: "2026-12-23T00:00:00Z",
      files,
    });
    const ref = { sha256: await manifestSha256(bytes), size: bytes.length };
    await alice.bucket.store.put(manifestKey(ref.sha256), bytes);
    published.get(`${did}/many`)!.versions[0]!.manifest = ref;
    const all = await links({ owner: did, dataset: "many", files: "*" });
    expect(all.files).toHaveLength(10_000);
    expect(all.truncated).toBe(true);
    const rest = await links({ owner: did, dataset: "many", files: ["10000.csv"] });
    expect(rest.truncated).toBeUndefined();
    expect(await (await fetch(rest.files[0]!.url)).text()).toBe(text);
  }, 60_000);
});

describe("rule 1: every refusal is the same", () => {
  test("whatever is missing, wrong or not allowed", async () => {
    const owner = alice.account.did;
    const nobody = `did:plc:${"z".repeat(24)}`;
    const hash = "0".repeat(64);
    const pub = { owner, dataset: "rivers", files: "*" };
    const priv = { owner, dataset: "secrets", files: "*" };
    const used = await token(network.member, alice);
    await links({ ...priv, delegationToken: used });

    const refusals: [string, unknown][] = [
      ["no such owner", { ...pub, owner: nobody }],
      ["no such dataset", { ...pub, dataset: "nothing" }],
      ["no such version", { ...pub, version: 9 }],
      ["no such manifest", { ...pub, manifest: hash }],
      ["no such file", { ...pub, files: ["a.csv", "other.csv"] }],
      ["private, no token", priv],
      ["private, not a token", { ...priv, delegationToken: "abc" }],
      ["private, a stranger", { ...priv, delegationToken: await token(network.stranger, alice) }],
      ["private, token used before", { ...priv, delegationToken: used }],
      [
        "private, token for another space",
        { ...priv, delegationToken: await token(network.member, bob) },
      ],
      [
        "allowed, but no such file",
        { ...priv, files: ["x"], delegationToken: await token(network.member, alice) },
      ],
      [
        "no such dataset, with a token for it",
        {
          ...priv,
          dataset: "nothing",
          delegationToken: await token(network.member, alice, "nothing"),
        },
      ],
      ["not JSON", "{"],
      ["not an object", "[]"],
      ["empty", ""],
      ["not a DID", { ...pub, owner: "alice.example.com" }],
      ["files missing", { owner, dataset: "rivers" }],
      ["path leaving the root", { ...pub, files: ["../a.csv"] }],
      ["too large", { ...pub, padding: "x".repeat(MAX_LINKS_BODY_BYTES) }],
    ];
    for (const [what, body] of refusals) {
      await expectRefused(await post(body)).catch((error) => {
        throw new Error(`${what}: ${error.message}`);
      });
    }
    const paths = [
      "/igloo/v1/nothing",
      "/igloo/v1/links",
      `/igloo/v1/files/${owner}/rivers/latest/none.csv`,
      `/igloo/v1/files/${owner}/rivers/latest`,
      `/igloo/v1/files/${owner}/rivers/newest/a.csv`,
      `/igloo/v1/files/${owner}/rivers/9/a.csv`,
      `/igloo/v1/files/${owner}/secrets/latest/s.csv`,
      `/igloo/v1/files/${owner}/rivers/latest/%E0%A4%A`,
      `/igloo/v1/manifests/${owner}/secrets/latest`,
      `/igloo/v1/manifests/${owner}/rivers/sha256:${hash}`,
      `/igloo/v1/datasets/${owner}/secrets`,
      `/igloo/v1/datasets/${nobody}/rivers`,
    ];
    for (const path of paths) await expectRefused(await gate.request(path));
  });

  test("the reasons are in the log", async () => {
    const owner = alice.account.did;
    await post({ owner, dataset: "secrets", files: "*" });
    await post({ owner, dataset: "nothing", files: "*" });
    await post({ owner, dataset: "rivers", files: ["none"] });
    expect(log.map(({ allowed, reason }) => [allowed, reason])).toEqual([
      [false, "NoToken"],
      [false, "NoSuchDataset"],
      [false, "NoSuchFile"],
    ]);
  });

  test("a private name costs the same questions as one that doesn't exist", async () => {
    const owner = alice.account.did;
    for (const dataset of ["secrets", "nothing"]) {
      const delegationToken = await token(network.stranger, alice, dataset);
      await expectRefused(await post({ owner, dataset, files: "*", delegationToken }));
    }
    expect(asked.map(({ space }) => space)).toEqual([
      spaceUri(owner, "secrets"),
      spaceUri(owner, "nothing"),
    ]);
  });

  test("nothing is read about a private dataset before the answer is yes", async () => {
    const owner = alice.account.did;
    const ask = async (delegationToken?: string) =>
      post({ owner, dataset: "secrets", files: "*", delegationToken });
    await expectRefused(await ask());
    await expectRefused(await ask(await token(network.stranger, alice)));
    for (const path of ["files", "manifests", "datasets"]) {
      const rest = { files: "/latest/s.csv", manifests: "/latest", datasets: "" }[path];
      await expectRefused(await gate.request(`/igloo/v1/${path}/${owner}/secrets${rest}`));
    }
    expect(loaded).toEqual([]);
    expect((await ask(await token(network.member, alice))).status).toBe(200);
    expect(loaded).toEqual(["secrets"]);
  });

  test("being asked too much is said without looking anything up, or only to someone allowed", async () => {
    const owner = alice.account.did;
    const ask = async (body: object) =>
      gate.request(
        "/igloo/v1/links",
        { method: "POST", body: JSON.stringify({ owner, files: "*", ...body }) },
        { spend: () => 7 },
      );
    const allowed = await ask({ dataset: "rivers" });
    expect(allowed.status).toBe(429);
    expect(allowed.headers.get("retry-after")).toBe("7");
    expect(await allowed.text()).toStartWith('{"error":"RateLimited"');
    await expectRefused(await ask({ dataset: "secrets" }));
    await expectRefused(await ask({ dataset: "nothing" }));
    expect(log.map((d) => [d.allowed, d.reason])).toEqual([
      [false, "RateLimited"],
      [false, "NoToken"],
      [false, "NoSuchDataset"],
    ]);
  });

  test("a bucket or PDS that fails is a refusal too, and the log has no key", async () => {
    const owner = alice.account.did;
    const broken = createGate({
      ...deps,
      readers: {
        forOwner: async (did) => {
          const reader = (await deps.readers.forOwner(did))!;
          const get: typeof reader.get = (key) => Promise.reject(new Error(`no ${key}`));
          return { ...reader, get };
        },
      },
      resolvePds: () => Promise.reject(new Error("down")),
    });
    await expectRefused(await post({ owner, dataset: "rivers", files: "*" }, broken));
    const delegationToken = await token(network.member, alice);
    await expectRefused(
      await post({ owner, dataset: "secrets", files: "*", delegationToken }, broken),
    );
    expect(log.map((d) => d.reason)).toEqual(["Failed: Error", "Failed: Error"]);
  });
});

describe("rule 2: only files named in a published manifest", () => {
  test("a file that is in the bucket but in no manifest is not served", async () => {
    await alice.bucket.store.put("private-notes.txt", "notes");
    const owner = alice.account.did;
    await expectRefused(await post({ owner, dataset: "rivers", files: ["private-notes.txt"] }));
    await expectRefused(
      await gate.request(`/igloo/v1/files/${owner}/rivers/latest/private-notes.txt`),
    );
    // Nor by its key, even one a manifest uses.
    const [file] = (await links({ owner, dataset: "rivers", files: ["a.csv"] })).files;
    await expectRefused(await post({ owner, dataset: "rivers", files: [blobKey(file!.sha256)] }));
  });

  test("a manifest whose bytes were changed is not used", async () => {
    const ref = await publish(alice, "tampered", { "a.csv": "real" });
    const { store } = alice.bucket;
    const text = await (await store.get(manifestKey(ref.sha256))).text();
    await store.put(manifestKey(ref.sha256), text.replace("a.csv", "b.csv"));
    await expectRefused(await post({ owner: alice.account.did, dataset: "tampered", files: "*" }));
    expect(log.at(-1)!.reason).toBe("BadManifest");
  });

  test("a version that points to another dataset's or owner's manifest is not used", async () => {
    const { did } = bob.account;
    const theirs = published.get(`${alice.account.did}/secrets`)!.versions[0]!;
    // Bob knows the hash, has the bytes, and publishes them as his own.
    const bytes = await (await alice.bucket.store.get(manifestKey(theirs.manifest.sha256))).bytes();
    await bob.bucket.store.put(manifestKey(theirs.manifest.sha256), bytes);
    published.set(`${did}/stolen`, {
      ...published.get(`${did}/rivers`)!,
      versions: [theirs],
    });
    await expectRefused(await post({ owner: did, dataset: "stolen", files: "*" }));
    expect(log.at(-1)!.reason).toBe("ForeignManifest");
  });

  test("manifests are read a few at a time, however many are asked for", async () => {
    let now = 0;
    let most = 0;
    const cache = new ManifestCache(100);
    const reader = {
      connection: { id: "x" },
      get: async () => {
        most = Math.max(most, ++now);
        await Bun.sleep(1);
        now--;
        throw new Error("stop here");
      },
    } as never;
    const ask = (i: number, size: number) =>
      cache.get(reader, { sha256: String(i).padStart(64, "0"), size }).catch(() => "failed");
    const all = Array.from({ length: 20 }, (_, i) => ask(i, 40));
    expect(await Promise.all(all)).toEqual(Array(20).fill("failed"));
    expect(most).toBe(2);
    // One larger than the whole allowance still gets its turn, by itself.
    expect(await Promise.all([ask(30, 40), ask(31, 500), ask(32, 40)])).toHaveLength(3);
  });

  test("a manifest made to hurt whoever parses it is only a bad manifest", async () => {
    const { did } = alice.account;
    const good = published.get(`${did}/rivers`)!;
    const deep = `{"igloo":1,"files":${"[".repeat(2_000_000)}${"]".repeat(2_000_000)}}`;
    const proto = `{"__proto__":{"igloo":1},"constructor":{"prototype":{"x":1}}}`;
    for (const [slug, text] of Object.entries({ deep, proto })) {
      const bytes = bytesOf(text);
      const ref = { sha256: await manifestSha256(bytes), size: bytes.length };
      await alice.bucket.store.put(manifestKey(ref.sha256), bytes);
      published.set(`${did}/${slug}`, {
        ...good,
        versions: [{ ...good.versions[0]!, manifest: ref }],
      });
      await expectRefused(await post({ owner: did, dataset: slug, files: "*" }));
    }
  });

  test("the gate is only given reading by key", async () => {
    const reader = (await deps.readers.forOwner(alice.account.did))!;
    expect(Object.keys(reader).sort()).toEqual(["connection", "exists", "get", "head", "signGet"]);
  });
});

describe("rule 3: the owner's PDS decides, every time", () => {
  const ask = async (reader: TestAccount, owner = alice) =>
    post({
      owner: owner.account.did,
      dataset: "secrets",
      files: "*",
      delegationToken: await token(reader, owner),
    });

  test("a member gets links; so does the owner; a stranger doesn't", async () => {
    const res = await ask(network.member);
    const answer = linksResponse.parse(await res.json());
    expect(await (await fetch(answer.files[0]!.url)).text()).toBe("secret of maya.test");
    expect((await ask(alice.account)).status).toBe(200);
    await expectRefused(await ask(network.stranger));
    expect(log.map(({ allowed, reader }) => [allowed, reader])).toEqual([
      [true, network.member.did],
      [true, alice.account.did],
      [false, undefined],
    ]);
  });

  test("the PDS asked is the owner's, whatever the request says", async () => {
    await ask(network.member);
    await ask(bob.account, bob);
    expect(asked).toEqual([
      { ownerPds: alice.account.pds, space: spaceUri(alice.account.did, "secrets") },
      { ownerPds: bob.account.pds, space: spaceUri(bob.account.did, "secrets") },
    ]);
  });

  test("someone removed is refused at once", async () => {
    const { did, call } = alice.account;
    const space = spaceUri(did, "secrets");
    await addMembers(call, space, [network.stranger.did]);
    expect((await ask(network.stranger)).status).toBe(200);
    // Even a token they already hold is no use.
    const held = await token(network.stranger, alice);
    await removeMembers(call, space, [network.stranger.did]);
    await expectRefused(
      await post({ owner: did, dataset: "secrets", files: "*", delegationToken: held }),
    );
    await expectRefused(await ask(network.stranger));
  });

  test("a token sent for a public dataset goes nowhere", async () => {
    const delegationToken = await token(network.member, alice);
    await links({ owner: alice.account.did, dataset: "rivers", files: [], delegationToken });
    expect(asked).toEqual([]);
  });
});

describe("rule 4: nothing crosses between owners", () => {
  test("the same names give each owner's own files, from their own bucket", async () => {
    for (const { account, bucket } of [alice, bob]) {
      const answer = await links({ owner: account.did, dataset: "rivers", files: ["a.csv"] });
      expect(answer.files[0]!.url).toContain(`/${bucket.bucket}/`);
      expect(answer.manifest.url).toContain(`/${bucket.bucket}/`);
      expect(await (await fetch(answer.files[0]!.url)).text()).toBe(`v2 of ${account.handle}`);
    }
  });

  test("permission from one owner is worth nothing with the other", async () => {
    const request = { owner: bob.account.did, dataset: "secrets", files: "*" };
    // Sam is Alice's member: refused with a token for Alice's Space, and with one for Bob's.
    for (const owner of [alice, bob]) {
      const delegationToken = await token(network.member, owner);
      await expectRefused(await post({ ...request, delegationToken }));
    }
    // Alice owns a private dataset of the same name, which gives her nothing here either.
    const delegationToken = await token(alice.account, bob);
    await expectRefused(await post({ ...request, delegationToken }));
    expect(log.map((d) => d.reason)).toEqual([
      "WrongSpace",
      "Refused: SpaceNotFound",
      "Refused: SpaceNotFound",
    ]);
  });

  test("one owner's manifest hash means nothing under the other's name", async () => {
    const { manifest } = published.get(`${alice.account.did}/rivers`)!.versions[0]!;
    await links({ owner: alice.account.did, dataset: "rivers", files: [] }); // Now in memory.
    const { did } = bob.account;
    await expectRefused(
      await post({ owner: did, dataset: "rivers", files: "*", manifest: manifest.sha256 }),
    );
    await expectRefused(
      await gate.request(`/igloo/v1/files/${did}/rivers/sha256:${manifest.sha256}/a.csv`),
    );
  });
});

describe("rule 5: links are short and narrow", () => {
  test("they expire when the answer says, cover one object and only GET", async () => {
    const before = Date.now();
    const short = createGate({ ...deps, linkSeconds: 60 });
    const res = await post(
      { owner: alice.account.did, dataset: "rivers", files: ["a.csv"] },
      short,
    );
    const { files, manifest, expiresAt } = linksResponse.parse(await res.json());
    expect(Date.parse(expiresAt) - before).toBeGreaterThanOrEqual(60_000);
    expect(Date.parse(expiresAt) - before).toBeLessThan(65_000);
    const url = new URL(files[0]!.url);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    for (const method of ["PUT", "DELETE"]) {
      expect((await fetch(url, { method })).status).toBe(403);
    }
    const other = new URL(manifest.url);
    other.search = url.search;
    expect((await fetch(other)).status).toBe(403);
    other.search = "";
    expect((await fetch(other)).status).toBe(403);
  });
});

describe("rule 5, continued", () => {
  test("no setting makes a link last longer than an hour", async () => {
    const lasting = createGate({ ...deps, linkSeconds: 604_800 });
    const { did } = alice.account;
    const res = await post({ owner: did, dataset: "rivers", files: ["a.csv"] }, lasting);
    const { files, expiresAt } = linksResponse.parse(await res.json());
    expect(new URL(files[0]!.url).searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + 3600_000);
    const plain = await lasting.request(`/igloo/v1/files/${did}/rivers/latest/a.csv`);
    const location = new URL(plain.headers.get("location")!);
    expect(location.searchParams.get("X-Amz-Expires")).toBe("3600");
  });

  test("asking for one file ten thousand times signs it once", async () => {
    let signed = 0;
    const counting = createGate({
      ...deps,
      readers: {
        forOwner: async (did) => {
          const reader = (await deps.readers.forOwner(did))!;
          return {
            ...reader,
            signGet: (...args: Parameters<typeof reader.signGet>) => {
              signed++;
              return reader.signGet(...args);
            },
          };
        },
      },
    });
    const files = Array(10_000).fill("a.csv");
    const res = await post({ owner: alice.account.did, dataset: "rivers", files }, counting);
    expect(res.status).toBe(200);
    expect(signed).toBe(2); // The file and the manifest.
  });
});

describe("rule 6: the log says who and what, and no secrets", () => {
  test("for a private read", async () => {
    const delegationToken = await token(network.member, alice);
    const answer = await links({
      owner: alice.account.did,
      dataset: "secrets",
      files: "*",
      delegationToken,
    });
    expect(log).toEqual([
      {
        owner: alice.account.did,
        dataset: "secrets",
        action: "links",
        allowed: true,
        reader: network.member.did,
        version: 1,
        files: 1,
      },
    ]);
    const text = JSON.stringify(log);
    const signature = new URL(answer.files[0]!.url).searchParams.get("X-Amz-Signature")!;
    for (const secret of [delegationToken, signature, "igloo/v1/blobs"]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("plain URLs for public files", () => {
  const url = (path = "deep/b%20%C3%A9.csv", ref = "latest") =>
    `/igloo/v1/files/${alice.account.did}/rivers/${ref}/${path}`;

  test("GET redirects to a signed link", async () => {
    for (const ref of ["latest", "2"]) {
      const res = await gate.request(url(undefined, ref));
      expect(res.status).toBe(302);
      const file = await fetch(res.headers.get("location")!);
      expect(await file.text()).toBe("0123456789");
      expect(file.headers.get("content-disposition")).toContain("b%20%C3%A9.csv");
    }
    const v1 = await gate.request(url("a.csv", "1"));
    expect(await (await fetch(v1.headers.get("location")!)).text()).toBe("v1 of maya.test");
  });

  test("HEAD is answered from the manifest", async () => {
    const res = await gate.request(url(), { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("10");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("etag")).toBe(`"${await manifestSha256(bytesOf("0123456789"))}"`);
    const missing = await gate.request(url("none.csv"), { method: "HEAD" });
    expect(missing.status).toBe(404);
  });

  test("streaming, whole and in part, always as a download that can't run", async () => {
    const whole = await gate.request(`${url()}?stream=1`);
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe("0123456789");
    expect(whole.headers.get("content-disposition")).toStartWith("attachment;");
    expect(whole.headers.get("content-security-policy")).toContain("sandbox");
    expect(whole.headers.get("content-type")).toBe("application/octet-stream");

    const streaming = createGate({ ...deps, stream: true });
    for (const [range, body, header] of [
      ["bytes=2-4", "234", "bytes 2-4/10"],
      ["bytes=7-", "789", "bytes 7-9/10"],
      ["bytes=-2", "89", "bytes 8-9/10"],
      ["bytes=8-99", "89", "bytes 8-9/10"],
    ] as const) {
      const res = await streaming.request(url(), { headers: { range } });
      expect(res.status).toBe(206);
      expect(await res.text()).toBe(body);
      expect(res.headers.get("content-range")).toBe(header);
      expect(res.headers.get("content-length")).toBe(String(body.length));
    }
    const beyond = await streaming.request(url(), { headers: { range: "bytes=10-" } });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe("bytes */10");
    const stale = await streaming.request(url(), {
      headers: { range: "bytes=2-4", "if-range": '"other"' },
    });
    expect(stale.status).toBe(200);
  });

  test("a file's name can't add a header or leave its quotes", async () => {
    const names = ['q".csv', "semi;x=y.html", "ünï\u00a0漢.csv", "%0d%0aset-cookie: a=b"];
    const files = Object.fromEntries(names.map((name) => [`odd/${name}`, "x"]));
    await publish(alice, "odd", files);
    for (const name of names) {
      const at = `/igloo/v1/files/${alice.account.did}/odd/latest/odd/${encodeURIComponent(name)}`;
      const direct = await gate.request(`${at}?stream=1`);
      const linked = await fetch((await gate.request(at)).headers.get("location")!);
      for (const res of [direct, linked]) {
        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(res.headers.get("content-type")).toBe("application/octet-stream");
        expect(res.headers.get("content-disposition")).toMatch(
          /^attachment; filename="[^"\\\r\n]*"; filename\*=UTF-8''[\w.%~!-]+$/,
        );
      }
    }
  });

  test("the manifest's exact bytes, and the records", async () => {
    const { did } = alice.account;
    const [v2, v1] = published.get(`${did}/rivers`)!.versions;
    const res = await gate.request(`/igloo/v1/manifests/${did}/rivers/1`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(await manifestSha256(bytes)).toBe(v1!.manifest.sha256);
    expect(res.headers.get("etag")).toBe(`"${v1!.manifest.sha256}"`);
    expect(res.headers.get("content-type")).toBe("application/json");

    const records = await gate.request(`/igloo/v1/datasets/${did}/rivers`);
    const body = gateDatasetResponse.parse(await records.json());
    expect(body.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(body.dataset.latest?.manifest).toEqual(v2!.manifest);
  });
});
