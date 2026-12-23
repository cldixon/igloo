import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NAMESPACE, NSID } from "@igloo/lexicon";
import { readProfile } from "./indexer.ts";
import {
  ADMIN,
  ALICE,
  BOB,
  datasetRecord,
  hashOf,
  instanceRecord,
  testSite,
  versionRecord,
  type TestSite,
} from "./test/network.ts";

let t: TestSite;
beforeEach(async () => {
  t = await testSite();
  t.net.addAccount(ALICE, "alice.test");
  await t.site.moderation.approve(ADMIN, ALICE);
  await t.site.start();
  await t.site.jobs.idle();
});
afterEach(() => t.dispose());

const hint = async (...uris: string[]) => {
  await t.site.jobs.hint(uris);
  await t.site.jobs.idle();
};
const wiki = () => t.site.queries.dataset("alice.test", "wiki");
const versionUri = (n: number) => `at://${ALICE}/${NSID.version}/wiki:${n}`;

describe("indexing from a hint", () => {
  test("a dataset, its version and its owner come from the PDS", async () => {
    await hint(t.net.publish(ALICE, "wiki"));
    const found = await wiki();
    expect(found?.dataset).toMatchObject({
      name: "alice.test/wiki",
      pinned: `${ALICE}/wiki@sha256:${hashOf(1)}`,
      latest: { version: 1, files: 2, formats: ["parquet"] },
    });
    expect(found?.versions).toHaveLength(1);
  });

  test("the version may arrive first, or only the version hint may arrive", async () => {
    t.net.publish(ALICE, "wiki");
    await hint(versionUri(1));
    expect((await wiki())?.dataset.latest?.version).toBe(1);
  });

  test("until the version it names is readable, a dataset is listed without one", async () => {
    const uri = t.net.publish(ALICE, "wiki");
    const version = t.net.records.get(versionUri(1))!;
    t.net.delete(versionUri(1));
    await hint(uri);
    expect((await wiki())?.dataset.latest).toBeUndefined();
    t.net.records.set(versionUri(1), version);
    await hint(versionUri(1));
    expect((await wiki())?.dataset.latest?.version).toBe(1);
  });

  test("a version that names another manifest than the dataset does is not its latest", async () => {
    const uri = t.net.publish(ALICE, "wiki");
    t.net.put(
      ALICE,
      NSID.version,
      "wiki:1",
      versionRecord("wiki", 1, { manifest: { sha256: hashOf(9), size: 1 } }),
    );
    await hint(uri);
    expect((await wiki())?.dataset.latest).toBeUndefined();
  });

  test("deleting a record removes it", async () => {
    const uri = t.net.publish(ALICE, "wiki", { readme: "zebra" });
    await hint(uri);
    t.net.delete(uri);
    await hint(uri);
    expect(await wiki()).toBeNull();
    expect((await t.site.queries.search({ q: "zebra" })).datasets).toEqual([]);
  });

  test("a record that turns invalid, or sits under the wrong key, is removed", async () => {
    const uri = t.net.publish(ALICE, "wiki");
    await hint(uri);
    t.net.put(ALICE, NSID.dataset, "wiki", datasetRecord("other"));
    await hint(uri);
    expect(await wiki()).toBeNull();
  });

  test("private and unrelated collections are never fetched", async () => {
    t.net.calls.length = 0;
    await hint(`at://${ALICE}/app.bsky.feed.post/1`, `at://${ALICE}/${NAMESPACE}.dataDir/x`);
    expect(t.net.calls).toEqual([]);
  });

  test("a handle counts only when it points back", async () => {
    t.net.handles.set("alice.test", BOB);
    await hint(t.net.publish(ALICE, "wiki"));
    expect(await wiki()).toBeNull();
    const found = await t.site.queries.dataset(ALICE, "wiki");
    expect(found?.dataset.handle).toBeUndefined();
    expect(found?.dataset.name).toBe(`${ALICE}/wiki`);
  });

  test("a verified handle survives a failed lookup, but not pointing elsewhere", async () => {
    await hint(t.net.publish(ALICE, "wiki"));
    t.net.handles.delete("alice.test");
    await t.rebuild();
    expect((await wiki())?.dataset.handle).toBe("alice.test");
    t.net.handles.set("alice.test", BOB);
    await t.rebuild();
    expect(await wiki()).toBeNull();
    expect((await t.site.queries.dataset(ALICE, "wiki"))?.dataset.name).toBe(`${ALICE}/wiki`);
  });

  test("a PDS that is down is tried again, then given up on, and a new hint starts over", async () => {
    const uri = t.net.publish(ALICE, "wiki");
    t.net.down.add("pds.example.com");
    await t.site.jobs.hint([uri]);
    while ((await t.site.jobs.stats()).dead === 0) await Bun.sleep(2);
    expect((await t.site.jobs.stats()).recentDead[0]).toMatchObject({ key: uri, attempts: 6 });
    t.net.down.clear();
    await hint(uri);
    expect(await wiki()).not.toBeNull();
    expect((await t.site.jobs.stats()).dead).toBe(0);
  });
});

describe("reconcile", () => {
  test("fills an empty index from the relay, and repairs drift", async () => {
    t.net.publish(ALICE, "wiki", {}, 3);
    const stale = t.net.publish(ALICE, "stale");
    t.net.put(ALICE, NSID.instance, "data.alice.test", instanceRecord());
    await t.rebuild();
    expect((await wiki())?.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(await t.site.queries.instances(ALICE)).toHaveLength(1);

    t.net.delete(stale);
    t.net.publish(ALICE, "wiki", { title: "New title" }, 3);
    await t.rebuild();
    expect(await t.site.queries.dataset(ALICE, "stale")).toBeNull();
    expect((await wiki())?.dataset.title).toBe("New title");
  });

  test("an unreachable PDS doesn't empty the index; a deleted account does", async () => {
    t.net.publish(ALICE, "wiki");
    await t.rebuild();
    t.net.down.add("pds.example.com");
    await t.rebuild();
    expect(await wiki()).not.toBeNull();
    t.net.down.clear();
    t.net.gone.add(ALICE);
    await t.rebuild();
    expect(await wiki()).toBeNull();
    expect((await t.site.stats()).index).toEqual({
      owners: 0,
      datasets: 0,
      versions: 0,
      instances: 0,
    });
  });

  test("an unreachable relay still leaves known owners checked", async () => {
    await hint(t.net.publish(ALICE, "wiki"));
    t.net.publish(ALICE, "wiki", { title: "Changed" });
    t.net.down.add("relay1.us-east.bsky.network");
    await t.rebuild();
    expect((await wiki())?.dataset.title).toBe("Changed");
  });
});

describe("per-account limits", () => {
  beforeEach(async () => {
    await t.dispose();
    t = await testSite({ IGLOO_MAX_DATASETS_PER_OWNER: "2", IGLOO_MAX_VERSIONS_PER_OWNER: "5" });
    t.net.addAccount(ALICE, "alice.test");
    t.net.addAccount(BOB, "bob.test");
    await t.site.moderation.approve(ADMIN, ALICE);
    await t.site.moderation.approve(ADMIN, BOB);
    await t.site.start();
  });

  test("one account can't flood the index, and others are unaffected", async () => {
    for (let i = 0; i < 6; i++) t.net.publish(ALICE, `d${i}`);
    t.net.publish(BOB, "ok");
    await t.rebuild();
    await hint(t.net.publish(ALICE, "more"));
    expect(await t.site.queries.ownerDatasets(ALICE)).toHaveLength(2);
    expect(await t.site.queries.ownerDatasets(BOB)).toHaveLength(1);
    expect((await t.site.stats()).index.versions).toBeLessThanOrEqual(6);
  });

  test("a new version pushes out the oldest, and a rebuild keeps it that way", async () => {
    t.net.publish(ALICE, "wiki", {}, 9);
    for (let n = 1; n <= 9; n++) await hint(versionUri(n));
    const kept = async () => (await wiki())?.versions.map((v) => v.version);
    expect(await kept()).toEqual([9, 8, 7, 6, 5]);
    await t.rebuild();
    expect(await kept()).toEqual([9, 8, 7, 6, 5]);
    expect((await wiki())?.dataset.latest?.version).toBe(9);
  });
});

describe("accounts nobody has approved", () => {
  test("take little room, and the rest is fetched once they are", async () => {
    await t.dispose();
    t = await testSite();
    t.net.addAccount(ALICE, "alice.test");
    await t.site.start();
    for (let i = 0; i < 15; i++) t.net.publish(ALICE, `d${i}`, {}, 3);
    await t.rebuild();
    await hint(t.net.publish(ALICE, "more"));
    const { index } = await t.site.stats();
    expect(index.datasets).toBe(10);
    expect(index.versions).toBeLessThanOrEqual(20);
    await t.site.moderation.approve(ADMIN, ALICE);
    await t.site.jobs.idle();
    expect((await t.site.stats()).index).toMatchObject({ datasets: 16, versions: 46 });
  });

  test("stop being added when too many are waiting; approved ones aren't affected", async () => {
    await t.dispose();
    t = await testSite();
    t.net.addAccount(ALICE, "alice.test");
    t.net.addAccount(BOB, "bob.test");
    await t.site.moderation.approve(ADMIN, BOB);
    await t.db.batch(
      Array.from({ length: 2000 }, (_, i) =>
        t.db
          .prepare("INSERT INTO owners (did, first_seen_at, refreshed_at) VALUES (?, 0, 0)")
          .bind(`did:plc:flood${i}`),
      ),
    );
    await t.site.start();
    await hint(t.net.publish(ALICE, "wiki"));
    await hint(t.net.publish(BOB, "wiki"));
    expect(await t.site.store.owner(ALICE)).toBeNull();
    expect(await t.site.store.owner(BOB)).not.toBeNull();
  });

  test("a record far larger than any real one is not kept", async () => {
    await hint(t.net.publish(ALICE, "huge", { padding: "x".repeat(300_000) } as object));
    expect((await t.site.store.indexed(ALICE)).datasets.has("huge")).toBe(false);
  });
});

test("an avatar can only be the owner's own blob on Bluesky's CDN", () => {
  const cid = "bafkreiabcdefghijklmnopqrstuvwxyz234567";
  expect(readProfile(ALICE, { displayName: " Al ", avatar: { ref: { $link: cid } } })).toEqual({
    displayName: "Al",
    avatar: `https://cdn.bsky.app/img/avatar/plain/${ALICE}/${cid}@jpeg`,
  });
  for (const avatar of ["https://evil.test/a.png", { ref: { $link: "../../evil" } }, null]) {
    expect(readProfile(ALICE, { avatar }).avatar).toBeNull();
  }
  expect(readProfile(ALICE, "nonsense")).toEqual({ displayName: null, avatar: null });
});
