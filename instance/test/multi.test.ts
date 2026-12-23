/** An instance for many accounts: with uploads on, with uploads off, and its admins. */
import { spaceUri } from "@igloo/lexicon";
import { linksResponse } from "@igloo/lexicon/api";
import { getDelegationToken } from "@igloo/spaces";
import { startTestNetwork, type TestAccount, type TestNetwork } from "@igloo/spaces/testing";
import type { ObjectStore, Storage } from "@igloo/storage";
import { startS3Server, type TestBucket, type TestS3Server } from "@igloo/storage/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createConsole } from "../src/api/console.ts";
import { createTools } from "../src/api/tools.ts";
import type { Env } from "../src/settings.ts";
import type { Account, InstanceDetail, Status, Terms } from "../src/shared/types.ts";
import { askGate, Browser, refusal, startInstance, Tool, type TestInstance } from "./support.ts";

let network: TestNetwork;
let s3: TestS3Server;
let bucket: TestBucket;
let server: TestInstance;
let admin: Person;
let ann: Person;
let ben: Person;

type Person = { account: TestAccount; browser: Browser; tool: Tool };

const WRITES = [
  "put",
  "delete",
  "copy",
  "signPut",
  "createMultipart",
  "signPart",
  "completeMultipart",
  "abortMultipart",
] as const satisfies (keyof ObjectStore)[];
/** Every call that could change a bucket, as "owner method key". */
let writes: string[] = [];

/** The instance's storage, with its writes noted. */
function watched(storage: Storage): Storage {
  const watch = (store: ObjectStore): ObjectStore => {
    const copy = { ...store };
    for (const name of WRITES) {
      const method = store[name] as (...args: unknown[]) => unknown;
      (copy as Record<string, unknown>)[name] = (...args: unknown[]) => {
        writes.push(`${store.connection.owner} ${name} ${args[0]}`);
        return method(...args);
      };
    }
    return copy;
  };
  return {
    ...storage,
    open: async (connection) => watch(await storage.open(connection)),
    forOwner: async (did) => {
      const store = await storage.forOwner(did);
      return store && watch(store);
    },
  };
}

async function join(account: TestAccount): Promise<Person> {
  const browser = new Browser(server.url);
  expect(await browser.signIn(account)).toBe("/admin");
  const { secret } = await browser.post("/tokens", {
    name: "all",
    datasets: ["*"],
    actions: ["publish", "share", "read"],
  });
  return { account, browser, tool: new Tool(server.url, secret) };
}

const LICENSED = { license: "CC0-1.0" };
const links = (owner: string, dataset: string) =>
  askGate(server.url, { owner, dataset, files: "*" });
const keys = async () => {
  const { objects } = await (await bucket.storage.listerForOwner("did:web:x.test"))!.list("");
  return objects.map(({ key }) => key);
};

beforeAll(async () => {
  [network, s3] = await Promise.all([startTestNetwork(), startS3Server()]);
  bucket = await s3.createBucket("did:web:x.test");
  const env: Env = {
    ...bucket.env,
    IGLOO_MODE: "multi",
    IGLOO_UPLOADS: "on",
    IGLOO_ADMIN_DIDS: network.owner.did,
    IGLOO_QUOTA_BYTES: "10000",
    IGLOO_MAX_FILE_BYTES: "5000",
  };
  server = await startInstance(network, env, { wrapStorage: watched });
}, 120_000);
afterAll(async () => {
  await server?.remove();
  await Promise.all([network?.stop(), s3?.stop()]);
}, 30_000);

describe("uploads on", () => {
  test("anyone can sign in, without a setup code", async () => {
    [admin, ann, ben] = [
      await join(network.owner),
      await join(network.member),
      await join(network.stranger),
    ];
    const status = await ann.browser.get<Status>("/status");
    expect(status).toMatchObject({
      mode: "multi",
      claimed: true,
      uploads: true,
      account: { did: ann.account.did, admin: false, uploads: true, termsNeeded: true },
    });
    expect(status.owner).toBeUndefined();
    expect((await admin.browser.get<Status>("/status")).account!.admin).toBe(true);
  }, 30_000);

  test("publishing needs the terms and a licence, and both are kept", async () => {
    const files = { "a.csv": "ann" };
    const { did } = ann.account;
    expect(await refusal(ann.tool.publish(did, "same", files, { meta: LICENSED }))).toBe(
      "403 TermsNeeded",
    );
    const terms = await ann.browser.get<Terms>("/terms");
    expect(terms).toMatchObject({ draft: true });
    expect(terms.text.length).toBeGreaterThan(200);
    expect(
      await refusal(ann.browser.post("/account/terms", { accept: true, version: "older" })),
    ).toBe("409 TermsChanged");
    for (const { browser } of [admin, ann, ben]) {
      await browser.post("/account/terms", { accept: true, version: terms.version });
    }
    expect(await refusal(ann.tool.publish(did, "same", files))).toBe("400 LicenseNeeded");
    await ann.tool.publish(did, "same", files, { meta: LICENSED });
    const row = await server.instance.db
      .prepare("SELECT license, terms_accepted_at, terms_version FROM versions WHERE owner = ?")
      .bind(did)
      .first<{ license: string; terms_accepted_at: string; terms_version: string }>();
    expect(row!.license).toBe("CC0-1.0");
    expect(Date.parse(row!.terms_accepted_at)).toBeGreaterThan(0);
    expect(row!.terms_version).toBe(terms.version);

    // New wording is asked about again.
    const accepted = async (version: string) =>
      server.instance.db
        .prepare("UPDATE accounts SET terms_version = ? WHERE did = ?")
        .bind(version, did)
        .run();
    await accepted("older");
    expect((await ann.browser.get<Status>("/status")).account!.termsNeeded).toBe(true);
    expect(await refusal(ann.tool.publish(did, "same", files, { meta: LICENSED }))).toBe(
      "403 TermsNeeded",
    );
    await accepted(terms.version);
  });

  test("each account has its own folder, datasets and members", async () => {
    await ben.tool.publish(ben.account.did, "same", { "a.csv": "ben" }, { meta: LICENSED });
    const stored = await keys();
    for (const { account } of [ann, ben]) {
      const mine = stored.filter((key) => key.startsWith(`owners/${account.did}/igloo/v1/`));
      expect(mine.length).toBeGreaterThanOrEqual(2);
      const { files } = linksResponse.parse(await (await links(account.did, "same")).json());
      expect(await (await fetch(files[0]!.url)).text()).toBe(
        account === ann.account ? "ann" : "ben",
      );
    }
    expect(stored.every((key) => key.startsWith("owners/did:"))).toBe(true);
    expect((await ann.browser.get("/datasets")).datasets).toHaveLength(1);

    // Ben can't publish as Ann, nor see her bucket or people.
    expect(await refusal(ben.tool.publish(ann.account.did, "same", { "a.csv": "x" }))).toBe(
      "400 InvalidManifest",
    );
    expect(await refusal(ben.browser.get("/bucket?prefix=../"))).toBe("400 InvalidRequest");
    expect((await ben.browser.get(`/bucket?prefix=owners/${ann.account.did}`)).objects).toEqual([]);
    expect(
      await refusal(
        ben.browser.post("/datasets/same/draft/register", {
          keys: [`owners/${ann.account.did}/x`],
        }),
      ),
    ).toBe("404 NotFound");
    await ann.tool.publish(
      ann.account.did,
      "quiet",
      { "q.csv": "q" },
      { isPrivate: true, meta: LICENSED },
    );
    expect(await refusal(ben.browser.get("/datasets/quiet"))).toBe("404 NotFound");
    expect(await refusal(ben.tool.call("GET", "members?dataset=quiet"))).toBe("404 NotFound");
    const space = spaceUri(ann.account.did, "quiet");
    const ask = async (reader: TestAccount) =>
      (
        await askGate(server.url, {
          owner: ann.account.did,
          dataset: "quiet",
          files: "*",
          delegationToken: await getDelegationToken(reader.call, space),
        })
      ).status;
    expect(await ask(ben.account)).toBe(404);
    // An admin of the instance is no member either.
    expect(await ask(admin.account)).toBe(404);
    await ann.tool.call("POST", "members", { dataset: "quiet", add: [ben.account.did] });
    expect(await ask(ben.account)).toBe(200);
    await ann.tool.call("POST", "members", { dataset: "quiet", remove: [ben.account.did] });
    expect(await ask(ben.account)).toBe(404);
  }, 30_000);

  test("a file size limit and a quota, counted from when links are given out", async () => {
    const ask = (size: number, digit: string) =>
      ben.tool.call("POST", "uploads", {
        dataset: "big",
        objects: [{ kind: "blob", sha256: digit.repeat(64), size }],
      });
    expect(await refusal(ask(5001, "1"))).toBe("413 FileTooLarge");
    await ask(5000, "1");
    await ask(5000, "1"); // The same object counts once.
    expect(await refusal(ask(5000, "2"))).toBe("413 QuotaExceeded");
    const { limits } = await ben.browser.get<InstanceDetail>("/instance");
    expect(limits!.usedBytes).toBeGreaterThan(5000);
    expect(limits!.usedBytes).toBeLessThan(10_000);
    await ben.browser.post("/datasets", { slug: "big" });
    const files = [{ path: "big.csv", size: 4999 }];
    expect(await refusal(ben.browser.post("/datasets/big/draft/uploads", { files }))).toBe(
      "413 QuotaExceeded",
    );
    // Admins have no limits.
    const big = { "big.csv": "x".repeat(20_000) };
    await admin.tool.publish(admin.account.did, "big", big, { meta: LICENSED });
  });

  test("only admins see and change accounts", async () => {
    for (const [method, path, body] of [
      ["GET", "/admin/accounts"],
      ["PATCH", `/admin/accounts/${ann.account.did}`, { hidden: true }],
      ["DELETE", `/admin/accounts/${ann.account.did}/files`],
    ] as const) {
      expect(await refusal(ben.browser.call(method, path, body))).toBe("403 NotAllowed");
    }
    const { accounts } = await admin.browser.get<{ accounts: Account[] }>("/admin/accounts");
    expect(accounts.map((a) => a.did).sort()).toEqual(
      [admin, ann, ben].map((p) => p.account.did).sort(),
    );
  });

  test("a hidden account is gone until it is shown again", async () => {
    const { did } = ann.account;
    const hide = (hidden: boolean) =>
      admin.browser.call("PATCH", `/admin/accounts/${did}`, { hidden });
    await hide(true);
    expect((await links(did, "same")).status).toBe(404);
    expect(JSON.stringify(await admin.browser.get("/public/datasets"))).not.toContain(did);
    expect(await refusal(ann.browser.get("/datasets"))).toBe("401 SignedOut");
    expect(await refusal(ann.tool.call("GET", "whoami"))).toBe("401 InvalidToken");
    expect(await new Browser(server.url).signIn(ann.account)).toBe("/admin?error=blocked");
    await hide(false);
    expect((await links(did, "same")).status).toBe(200);
  });

  test("an account's files can be deleted, and nobody else's", async () => {
    const before = await keys();
    const { did } = ben.account;
    const theirs = before.filter((key) => key.startsWith(`owners/${did}/`));
    const result = await admin.browser.call("DELETE", `/admin/accounts/${did}/files`);
    expect(result).toMatchObject({
      deleted: theirs.length,
      account: { hidden: true, usedBytes: 0 },
    });
    expect(await keys()).toEqual(before.filter((key) => !theirs.includes(key)));
    expect((await links(did, "same")).status).toBe(404);
    expect((await links(admin.account.did, "big")).status).toBe(200);
    await admin.browser.call("PATCH", `/admin/accounts/${did}`, { hidden: false });
  });
});

describe("uploads off", () => {
  beforeAll(async () => {
    // Something is under way when uploads are turned off.
    ann = await join(network.member); // Being hidden ended the first sign-in.
    await ann.browser.post("/datasets", { slug: "started" });
    await ann.browser.upload("started", { "a.csv": "a" });
    await server.stop();
    server = await server.restart({ IGLOO_UPLOADS: "off" });
    await server.instance.background.idle();
    writes = [];
  }, 30_000);

  test("info and status say so", async () => {
    const info = await (await fetch(`${server.url}/igloo/v1/info`)).json();
    expect(info).toMatchObject({ mode: "multi", uploads: false });
    const status = await ann.browser.get<Status>("/status");
    expect(status).toMatchObject({ uploads: false, account: { uploads: false } });
  });

  test("every upload, publish and storage route refuses, and storage is never written", async () => {
    const before = await keys();
    const manifest = { sha256: "0".repeat(64), size: 1 };
    const object = { kind: "blob", ...manifest };
    const location = { type: "gate", url: "https://mirror.example.org" };
    const tool = [
      ["POST", "uploads", { dataset: "same", objects: [object] }],
      [
        "POST",
        "uploads/complete",
        { dataset: "same", key: "k", id: "i", parts: [{ n: 1, etag: "e" }] },
      ],
      ["POST", "publish", { dataset: "same", private: false, manifest }],
      ["GET", "next-version?dataset=same"],
      ["POST", "metadata", { dataset: "same", meta: { title: "x" } }],
      ["POST", "locations", { dataset: "same", add: [location] }],
    ] as const;

    const { draft } = await ann.browser.get("/datasets/started");
    const file = `/datasets/started/draft/files/${draft.files[0].id}`;
    const upload = { files: [{ path: "b.csv", size: 1 }] };
    const pages = [
      ["POST", "/datasets", { slug: "new" }],
      ["PATCH", "/datasets/same", { title: "x" }],
      ["POST", "/datasets/same/locations", { add: [location] }],
      ["POST", "/datasets/same/draft", {}],
      ["POST", "/datasets/started/draft/uploads", upload],
      ["POST", "/datasets/started/draft/uploads/some-id/complete", {}],
      ["POST", "/datasets/started/draft/register", { prefix: "x" }],
      ["PATCH", file, { path: "c.csv" }],
      ["GET", `${file}/link`],
      ["DELETE", file],
      ["DELETE", "/datasets/started/draft"],
      ["POST", "/datasets/started/publish", {}],
      ["POST", "/datasets/started/ai-draft"],
      ["GET", "/bucket"],
      ["PUT", "/instance", { name: "Ann's" }],
      ["POST", "/instance/self-test"],
      ["POST", "/instance/rebuild"],
    ] as const;

    // Every way a proxy or an old tool might say "this is an admin". None of it is read.
    const claims: Record<string, string>[] = [
      {},
      {
        "x-forwarded-user": admin.account.did,
        "x-user": admin.account.did,
        "x-did": admin.account.did,
        "x-igloo-admin": admin.account.did,
        "x-igloo-owner": admin.account.did,
        "x-original-url": "/api/admin/accounts",
        "x-http-method-override": "GET",
        "x-forwarded-for": "127.0.0.1",
        "x-real-ip": "127.0.0.1",
        forwarded: "for=127.0.0.1",
      },
    ];
    for (const headers of claims) {
      for (const [method, path, body] of tool) {
        const refused = await refusal(ann.tool.call(method, path, body, headers));
        expect([path, refused]).toEqual([path, "403 UploadsOff"]);
      }
      for (const [method, path, body] of pages) {
        const refused = await refusal(ann.browser.call(method, path, body, headers));
        expect([path, refused]).toEqual([path, "403 UploadsOff"]);
      }
      expect(await refusal(ann.browser.call("GET", "/admin/accounts", undefined, headers))).toBe(
        "403 NotAllowed",
      );
    }

    // A route that changes something is on one of these lists. A new one has to be put on one.
    const allowed = [
      "POST /api/auth/login",
      "POST /api/auth/logout",
      "PATCH /api/admin/accounts/:did",
      "DELETE /api/admin/accounts/:did/files",
      "POST /api/account/terms",
      "DELETE /api/datasets/:slug",
      "POST /api/datasets/:slug/unpublish",
      "POST /api/datasets/:slug/members",
      "POST /api/tokens",
      "DELETE /api/tokens/:id",
      "POST /igloo/v1/members",
    ];
    const pattern = (path: string) =>
      new RegExp(`^${path.replace(/:\w+/g, "[^/]+").replaceAll("/", "\\/")}$`);
    const refused = [
      ...tool.map(([method, path]) => `${method} /igloo/v1/${path}`),
      ...pages.map(([method, path]) => `${method} /api${path}`),
    ];
    const routes = [createConsole(server.instance), createTools(server.instance)]
      .flatMap((app) => app.routes)
      .filter(({ method }) => !["GET", "ALL"].includes(method));
    expect(routes.length).toBeGreaterThan(20);
    const unlisted = routes.filter(
      ({ method, path }) =>
        !allowed.includes(`${method} ${path}`) &&
        !refused.some((r) => {
          const [m, p] = r.split(" ") as [string, string];
          return m === method && pattern(path).test(p);
        }),
    );
    expect(unlisted.map(({ method, path }) => `${method} ${path}`)).toEqual([]);

    // What is still allowed writes nothing to storage either.
    await ann.tool.call("POST", "members", { dataset: "quiet", add: [ben.account.did] });
    expect((await links(ann.account.did, "same")).status).toBe(200);
    await ann.browser.post("/datasets/same/unpublish");
    await ann.browser.call("DELETE", "/datasets/same");

    await server.instance.background.idle();
    expect(writes).toEqual([]);
    expect(await keys()).toEqual(before);
  }, 30_000);

  test("storage itself refuses, if a route ever forgot to ask", async () => {
    const store = (await server.instance.storage.forOwner(ann.account.did))!;
    expect(store.connection.readOnly).toBe(true);
    expect(store.put("x", "x")).rejects.toThrow();
    expect(store.signPut("x", { expiresIn: 60, size: 1 })).rejects.toThrow();
  });

  test("the instance's admins can still publish", async () => {
    const { did } = admin.account;
    await admin.tool.publish(did, "still", { "a.csv": "a" }, { meta: LICENSED });
    expect((await links(did, "still")).status).toBe(200);
  });
});
