import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { NAMESPACE, NSID } from "@igloo/lexicon";
import { datasetResponse, ownerResponse, searchResponse } from "@igloo/lexicon/api";
import { matchExpression } from "./queries.ts";
import {
  ADMIN,
  ALICE,
  BOB,
  instanceRecord,
  testSite,
  versionRecord,
  type TestSite,
} from "./test/network.ts";

let t: TestSite;
const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}T00:00:00Z`;

beforeAll(async () => {
  t = await testSite();
  const { net, site } = t;
  net.addAccount(ALICE, "alice.test");
  net.addAccount(BOB, "bob.test");
  net.put(ALICE, "app.bsky.actor.profile", "self", { displayName: "Alice" });
  net.put(ALICE, NSID.instance, "data.alice.test", instanceRecord());
  net.publish(ALICE, "usbr", {
    title: "Reservoir storage",
    description: "Daily levels",
    tags: ["water", "time-series"],
    readme: "Measured by the *Bureau of Reclamation*.",
    license: "CC-BY-4.0",
    updatedAt: day(5),
  });
  net.publish(ALICE, "rainfall", { title: "Rain", tags: ["water"], updatedAt: day(4) });
  net.publish(BOB, "prices", { title: "Prices", updatedAt: day(3) });
  net.put(
    BOB,
    NSID.version,
    "prices:1",
    versionRecord("prices", 1, {
      formats: ["csv"],
      columns: [
        { name: "Site", type: "INTEGER" },
        { name: "price", type: "DECIMAL(18,3)" },
      ],
    }),
  );
  net.put(BOB, NSID.dataset, "empty", {
    $type: NSID.dataset,
    name: "empty",
    locations: [{ type: "https", url: "https://pub.bob.test/data" }],
    createdAt: day(1),
  });
  await site.moderation.approve(ADMIN, ALICE);
  await site.moderation.approve(ADMIN, BOB);
  await site.start();
  await site.jobs.idle();
});
afterAll(() => t.dispose());

async function search(params: Record<string, string>) {
  const response = await t.get(`/api/v1/search?${new URLSearchParams(params)}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  return searchResponse.strict().parse(await response.json());
}
const slugs = async (params: Record<string, string>) =>
  (await search(params)).datasets.map((d) => d.slug);

describe("search", () => {
  test("with nothing to search for, newest first", async () => {
    expect(await slugs({})).toEqual(["usbr", "rainfall", "prices", "empty"]);
  });

  test("words match title, description, tags, README, handle and slug", async () => {
    for (const q of ["reservoir", "daily", "time-series", "reclamation", "usbr", "STORAGE lev"]) {
      expect(await slugs({ q })).toEqual(["usbr"]);
    }
    expect((await slugs({ q: "bob.test" })).sort()).toEqual(["empty", "prices"]);
    expect(await slugs({ q: "reservoir prices" })).toEqual([]);
  });

  test("search syntax in a query is just text", async () => {
    for (const q of ['"', '" OR "', "NEAR(", "title:x", "a* AND", "(", "-", "*", '""""', "\0"]) {
      await search({ q });
    }
    expect(await slugs({ q: "reservoir OR prices" })).toEqual([]);
    expect(matchExpression(' "a" b" ')).toBe('"a" "b"*');
  });

  test("filters by column, type, format, tag and owner, together", async () => {
    expect(await slugs({ column: "site" })).toEqual(["usbr", "rainfall", "prices"]);
    expect(await slugs({ column: "sit" })).toEqual([]);
    expect(await slugs({ type: "double" })).toEqual(["usbr", "rainfall"]);
    expect(await slugs({ type: "DECIMAL" })).toEqual(["prices"]);
    expect(await slugs({ type: "DEC" })).toEqual([]);
    expect(await slugs({ column: "site", type: "INTEGER" })).toEqual(["prices"]);
    expect(await slugs({ column: "price", type: "INTEGER" })).toEqual([]);
    expect(await slugs({ format: "csv" })).toEqual(["prices"]);
    expect(await slugs({ tag: "water" })).toEqual(["usbr", "rainfall"]);
    expect(await slugs({ owner: "BOB.test" })).toEqual(["prices", "empty"]);
    expect(await slugs({ owner: ALICE, q: "rain", tag: "water" })).toEqual(["rainfall"]);
  });

  test("pages through everything once, with and without words", async () => {
    for (const params of [{}, { q: "test" }] as Record<string, string>[]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await search({ ...params, limit: "1", ...(cursor ? { cursor } : {}) });
        expect(page.datasets).toHaveLength(1);
        seen.push(page.datasets[0]!.slug);
        cursor = page.cursor;
      } while (cursor);
      expect(seen.sort()).toEqual(["empty", "prices", "rainfall", "usbr"]);
    }
  });

  test("bad input is a 400 that says why", async () => {
    for (const query of [
      "limit=0",
      "limit=1000",
      "owner=nobody",
      "tag=Not%20a%20tag",
      "cursor=x",
      "cursor=eyJ0IjoxfQ",
    ]) {
      const response = await t.get(`/api/v1/search?${query}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "InvalidRequest" });
    }
  });
});

describe("datasets and owners", () => {
  test("a dataset by handle or DID", async () => {
    for (const who of ["alice.test", "Alice.Test", ALICE, encodeURIComponent(ALICE)]) {
      const response = await t.get(`/api/v1/datasets/${who}/usbr`);
      const body = datasetResponse.strict().parse(await response.json());
      expect(body.dataset.name).toBe("alice.test/usbr");
      expect(body.record.readme).toContain("Reclamation");
      expect(body.versions).toHaveLength(1);
    }
  });

  test("one with no version yet has no pinned name or latest", async () => {
    const body = datasetResponse.parse(
      await (await t.get("/api/v1/datasets/bob.test/empty")).json(),
    );
    expect(body.dataset.pinned).toBeUndefined();
    expect(body.dataset.latest).toBeUndefined();
    expect(body.versions).toEqual([]);
  });

  test("an owner with their datasets", async () => {
    const body = ownerResponse
      .strict()
      .parse(await (await t.get("/api/v1/owners/alice.test")).json());
    expect(body.owner).toEqual({ did: ALICE, handle: "alice.test", displayName: "Alice" });
    expect(body.datasets.map((d) => d.slug)).toEqual(["usbr", "rainfall"]);
  });

  test("anything else is the same 404", async () => {
    for (const path of [
      "datasets/alice.test/nope",
      "datasets/nobody.test/usbr",
      "datasets/alice.test/..%2f",
      "owners/nobody.test",
      "owners/x",
      "nothing",
    ]) {
      expect((await t.get(`/api/v1/${path}`)).status).toBe(404);
    }
  });

  test("info says there are no uploads", async () => {
    const body = await (await t.get("/api/v1/info")).json();
    expect(body).toEqual({ igloo: 1, software: expect.any(String), uploads: false });
    expect((await t.get("/healthz")).status).toBe(200);
  });
});

describe("notifyRecord", () => {
  const notify = (uri: unknown, address = "203.0.113.50") =>
    t.site.fetch(
      new Request(`http://inner/xrpc/${NSID.notifyRecord}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uri }),
      }),
      address,
    );
  const uri = (did: string, slug: string) => `at://${did}/${NSID.dataset}/${slug}`;

  test("re-fetches the record it names, and believes nothing else", async () => {
    t.net.publish(ALICE, "fresh", { title: "Fresh" });
    expect((await notify(uri(ALICE, "fresh"))).status).toBe(200);
    expect((await notify(uri(ALICE, "made-up"))).status).toBe(200);
    await t.site.jobs.idle();
    expect(await t.site.queries.dataset(ALICE, "fresh")).not.toBeNull();
    expect(await t.site.queries.dataset(ALICE, "made-up")).toBeNull();
  });

  test("refuses anything that isn't an igloo record", async () => {
    for (const bad of [null, "x", `at://${ALICE}/app.bsky.feed.post/1`, "at://alice.test/a/b"]) {
      expect((await notify(bad)).status).toBe(400);
    }
    expect((await notify(`at://${ALICE}/${NAMESPACE}.dataDir/x`)).status).toBe(400);
  });

  test("is limited per repo, from however many addresses", async () => {
    const statuses = [];
    for (let i = 0; i < 40; i++) {
      statuses.push((await notify(uri(BOB, "prices"), `198.51.100.${i}`)).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.at(-1)).toBe(429);
  });

  test("and per address, for however many repos", async () => {
    const statuses = [];
    for (let i = 0; i < 70; i++) {
      const did = `did:plc:${String.fromCharCode(97 + (i % 24)).repeat(23)}${i % 2 ? "x" : "y"}`;
      statuses.push((await notify(uri(did, "x"), "198.51.100.200")).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(60);
    const limited = await notify(uri(ALICE, "usbr"), "198.51.100.200");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
