import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { NSID } from "@igloo/lexicon";
import { createWebSession, webSessionCookie } from "@igloo/platform";
import { callTool } from "./test/mcp.ts";
import { ADMIN, ALICE, BOB, instanceRecord, testSite, type TestSite } from "./test/network.ts";

let t: TestSite;
beforeEach(async () => {
  t = await testSite();
  t.net.addAccount(ALICE, "alice.test");
  t.net.addAccount(BOB, "bob.test");
  t.net.publish(ALICE, "wiki", { title: "Wiki", tags: ["topic"] });
  t.net.publish(ALICE, "other", { title: "Other" });
  t.net.put(ALICE, NSID.instance, "data.alice.test", instanceRecord());
  await t.site.start();
  await t.site.jobs.idle();
});
afterEach(() => t.dispose());

/** Which of Alice's datasets each public surface shows. They must always agree. */
async function shown(): Promise<string[]> {
  const { site, get } = t;
  const json = async (path: string) => (await get(path)).json() as Promise<any>;
  const names = (list: { slug: string }[]) => list.map((d) => d.slug).sort();
  const feed = names((await site.queries.search({})).datasets);
  const surfaces: Record<string, string[]> = {
    search: names((await json("/api/v1/search?owner=alice.test")).datasets),
    words: names((await json("/api/v1/search?q=alice")).datasets),
    column: names((await json("/api/v1/search?column=site")).datasets),
    owner: names((await json("/api/v1/owners/alice.test")).datasets ?? []),
  };
  const direct = [];
  const described = [];
  for (const slug of ["other", "wiki"]) {
    if ((await get(`/api/v1/datasets/${ALICE}/${slug}`)).status === 200) direct.push(slug);
    if (!(await callTool(t, "describe", { name: `alice.test/${slug}` })).isError) {
      described.push(slug);
    }
  }
  const mcp = (await callTool(t, "search", {})).text;
  surfaces.direct = direct;
  surfaces.describe = described;
  surfaces.mcp = ["other", "wiki"].filter((slug) => mcp.includes(`alice.test/${slug}`));
  for (const [name, list] of Object.entries(surfaces)) {
    expect({ name, list }).toEqual({ name, list: feed });
  }
  return feed;
}
const queries = () => t.site.queries;
const moderation = () => t.site.moderation;

describe("publishers", () => {
  test("a new one is indexed and in the queue, but appears nowhere until approved", async () => {
    expect((await t.site.stats()).index.datasets).toBe(2);
    expect(await shown()).toEqual([]);
    expect(await queries().owner(ALICE)).toBeNull();
    expect(await queries().instances()).toEqual([]);
    expect(await queries().tags()).toEqual([]);
    expect(await moderation().pending()).toMatchObject([
      { did: ALICE, handle: "alice.test", datasets: 2 },
    ]);

    await moderation().approve(ADMIN, ALICE);
    expect(await shown()).toEqual(["other", "wiki"]);
    expect(await queries().instances()).toHaveLength(1);
    expect(await moderation().pending()).toEqual([]);
  });

  test("approval is once: what they publish later appears by itself", async () => {
    await moderation().approve(ADMIN, ALICE);
    t.net.publish(ALICE, "third");
    await t.rebuild();
    expect(await queries().ownerDatasets(ALICE)).toHaveLength(3);
  });

  test("a blocked one disappears, stays gone after a rebuild, and returns to the queue", async () => {
    await moderation().approve(ADMIN, ALICE);
    await moderation().block(ADMIN, ALICE, "spam");
    expect(await shown()).toEqual([]);
    expect(await queries().owner("alice.test")).toBeNull();
    expect(await queries().instances()).toEqual([]);

    t.net.publish(ALICE, "wiki", { title: "Changed" });
    await t.rebuild();
    await t.site.jobs.hint([`at://${ALICE}/${NSID.dataset}/wiki`]);
    await t.site.jobs.idle();
    expect(await shown()).toEqual([]);

    await moderation().unblock(ADMIN, ALICE);
    expect(await shown()).toEqual([]);
    expect(await moderation().pending()).toHaveLength(1);
    await moderation().approve(ADMIN, ALICE);
    await t.site.jobs.idle();
    expect(await shown()).toEqual(["other", "wiki"]);
    expect((await queries().dataset(ALICE, "wiki"))?.dataset.title).toBe("Changed");
  });

  test("a blocked account's new records are ignored, but its deletions are not", async () => {
    await moderation().block(ADMIN, ALICE, "spam");
    const added = t.net.publish(ALICE, "third");
    const wiki = `at://${ALICE}/${NSID.dataset}/wiki`;
    t.net.delete(wiki);
    await t.site.jobs.hint([added, wiki]);
    await t.site.jobs.idle();
    const { datasets } = await moderation().publisher(ALICE);
    expect(datasets.map((d) => d.slug)).toEqual(["other"]);
  });

  test("an account can be blocked before it publishes anything", async () => {
    await moderation().block(ADMIN, BOB, "known spammer");
    t.net.publish(BOB, "spam");
    await t.rebuild();
    expect((await moderation().publisher(BOB)).datasets).toEqual([]);
    expect(await queries().owner(BOB)).toBeNull();
  });
});

describe("hiding", () => {
  beforeEach(() => moderation().approve(ADMIN, ALICE));

  test("survives an update, a rebuild, and the whole index being lost", async () => {
    await moderation().hide(ADMIN, ALICE, "wiki", "copyright claim");
    expect(await shown()).toEqual(["other"]);

    t.net.publish(ALICE, "wiki", { title: "Back again?" }, 2);
    await t.site.jobs.hint([`at://${ALICE}/${NSID.dataset}/wiki`]);
    await t.site.jobs.idle();
    await t.rebuild();
    expect(await shown()).toEqual(["other"]);

    for (const table of ["datasets", "versions", "instances", "owners"]) {
      await t.db.prepare(`DELETE FROM ${table}`).run();
    }
    await t.rebuild();
    expect((await t.site.stats()).index.datasets).toBe(2);
    expect(await shown()).toEqual(["other"]);

    // Deleting and republishing under the same name doesn't get around it.
    const uri = `at://${ALICE}/${NSID.dataset}/wiki`;
    const record = t.net.records.get(uri)!;
    t.net.delete(uri);
    await t.rebuild();
    t.net.records.set(uri, record);
    await t.rebuild();
    expect(await shown()).toEqual(["other"]);

    await moderation().unhide(ADMIN, ALICE, "wiki");
    expect(await shown()).toEqual(["other", "wiki"]);
  });

  test("a hidden dataset's tags and columns don't leak into counts", async () => {
    expect(await queries().tags()).toEqual([{ tag: "topic", datasets: 1 }]);
    await moderation().hide(ADMIN, ALICE, "wiki", "x");
    expect(await queries().tags()).toEqual([]);
  });
});

describe("the log", () => {
  test("has who, what, why and when, for every decision and nothing public", async () => {
    await moderation().approve(ADMIN, ALICE, "looks fine");
    await moderation().hide(ADMIN, ALICE, "wiki", "copyright");
    await moderation().unhide(ADMIN, ALICE, "wiki", "resolved");
    await moderation().block(ADMIN, ALICE, "spam");
    const log = await moderation().log();
    expect(log.map(({ action, reason, slug }) => ({ action, reason, slug }))).toEqual([
      { action: "block", reason: "spam", slug: null },
      { action: "unhide", reason: "resolved", slug: "wiki" },
      { action: "hide", reason: "copyright", slug: "wiki" },
      { action: "approve", reason: "looks fine", slug: null },
    ]);
    expect(log.every((l) => l.actor === ADMIN && l.did === ALICE && l.at > 0)).toBe(true);
  });

  test("only admins decide, and removals need a reason", async () => {
    await expect(moderation().approve(BOB, BOB)).rejects.toThrow("Only an admin");
    await expect(moderation().hide(ALICE, ALICE, "wiki", "x")).rejects.toThrow("Only an admin");
    await expect(moderation().hide(ADMIN, ALICE, "wiki", " ")).rejects.toThrow("Say why");
    await expect(moderation().block(ADMIN, ALICE, "")).rejects.toThrow("Say why");
    expect(await moderation().log()).toEqual([]);
    expect(await moderation().state(ALICE)).toBe("pending");
  });
});

test("reports wait for an admin to close them", async () => {
  await moderation().report({
    did: ALICE,
    slug: "wiki",
    reason: "Copyright",
    details: "Mine.",
    contact: "",
  });
  const [report] = await moderation().openReports();
  expect(report).toMatchObject({ did: ALICE, slug: "wiki", handle: "alice.test", contact: null });
  await expect(
    moderation().report({ did: ALICE, slug: null, reason: "??", details: "", contact: "" }),
  ).rejects.toThrow("Choose a reason");
  await moderation().closeReport(ADMIN, report!.id, "not theirs");
  expect(await moderation().openReports()).toEqual([]);
  expect((await moderation().log())[0]).toMatchObject({ action: "close report", slug: "wiki" });
});

test("stats are for admins only", async () => {
  const as = async (did: string) =>
    t.get("/api/admin/stats", {
      headers: {
        cookie: `${webSessionCookie("https://site.test")}=${await createWebSession(t.db, did)}`,
      },
    });
  expect((await t.get("/api/admin/stats")).status).toBe(404);
  expect((await as(ALICE)).status).toBe(404);
  const stats = (await (await as(ADMIN)).json()) as any;
  expect(stats.jetstream).toMatchObject({ state: "off", events: 0, bytes: 0, maxKbps: 16 });
  expect(stats.moderation.pending).toBe(1);
});

/** The rules above hold only while the code keeps to one read path and one write path. */
describe("how the code is laid out", () => {
  const source = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
  const files = readdirSync(import.meta.dir).filter((f) => /^[a-z]+\.ts$/.test(f));

  test("the public query layer reads nothing but visible rows", () => {
    const from = [...source("queries.ts").matchAll(/\b(?:FROM|JOIN)\s+(\w+)/g)].map((m) => m[1]!);
    const derived = ["dataset_columns", "dataset_formats", "dataset_tags", "dataset_text"];
    expect(from.length).toBeGreaterThan(8);
    expect(from.filter((name) => !name.startsWith("visible_") && !derived.includes(name))).toEqual(
      [],
    );
  });

  test("only moderation.ts writes decisions", () => {
    const writes =
      /(?:INSERT (?:OR \w+ )?INTO|UPDATE|DELETE FROM) (?:publishers|hidden_datasets|moderation_log|reports)\b/;
    expect(files.filter((f) => writes.test(source(f)))).toEqual(["moderation.ts"]);
  });

  test("the API and MCP never touch the index themselves", () => {
    for (const name of ["api.ts", "mcp.ts"]) {
      expect(source(name)).not.toMatch(/\b(?:datasets|versions|owners|instances)\s+WHERE/);
      expect(source(name)).not.toContain("store");
    }
  });
});
