import { afterEach, expect, test } from "bun:test";
import { NSID } from "@igloo/lexicon";
import { createTestFileDb } from "@igloo/platform/testing";
import { migrated } from "./db.ts";
import { JobQueue, type JobHandler, type JobKind, type JobOptions } from "./jobs.ts";
import { ALICE, BOB } from "./test/network.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

const uri = (did: string, slug: string) => `at://${did}/${NSID.dataset}/${slug}`;
const noop: JobHandler = async () => {};
const handlers = (record: JobHandler, repo: JobHandler = noop): Record<JobKind, JobHandler> => ({
  record,
  repo,
  reconcile: noop,
});

async function setup(options: JobOptions = {}) {
  const file = await createTestFileDb();
  cleanup.push(file.dispose);
  const db = await migrated(file.db);
  const jobs = new JobQueue(db, { settleMs: 1, ...options });
  cleanup.push(() => jobs.stop());
  return { jobs, db, file };
}

test("the same record is fetched once however often it is hinted", async () => {
  const { jobs } = await setup();
  const seen: string[] = [];
  await jobs.hint([uri(ALICE, "a"), uri(ALICE, "a")]);
  await jobs.hint([uri(ALICE, "a"), uri(ALICE, "b"), "nonsense"]);
  await jobs.start(handlers(async (key) => void seen.push(key)));
  await jobs.idle();
  expect(seen.sort()).toEqual([uri(ALICE, "a"), uri(ALICE, "b")]);
});

test("a hint while the record is being read makes it be read again", async () => {
  const { jobs } = await setup();
  let runs = 0;
  await jobs.hint([uri(ALICE, "a")]);
  await jobs.start(
    handlers(async (key) => {
      if (runs++ === 0) await jobs.hint([key]);
    }),
  );
  while (runs < 2) await Bun.sleep(1);
  await jobs.idle();
  expect(runs).toBe(2);
});

test("concurrency is bounded, and one repo's jobs never overlap", async () => {
  const { jobs } = await setup({ concurrency: 3 });
  const dids = ["a", "b", "c", "d", "e"].map((c) => `did:plc:${c.repeat(24)}`);
  await jobs.hint(dids.flatMap((did) => [uri(did, "x"), uri(did, "y")]));
  const running = new Map<string, number>();
  let most = 0;
  await jobs.start(
    handlers(async (key) => {
      const did = key.split("/")[2]!;
      running.set(did, (running.get(did) ?? 0) + 1);
      expect(running.get(did)).toBe(1);
      most = Math.max(
        most,
        [...running.values()].reduce((a, b) => a + b),
      );
      await Bun.sleep(3);
      running.set(did, 0);
    }),
  );
  await jobs.idle();
  expect(most).toBe(3);
  expect(await jobs.stats()).toMatchObject({ queued: 0, dead: 0, done: 10, failed: 0 });
});

test("a flood of hints for one repo becomes a single walk of it", async () => {
  const { jobs, db } = await setup({ maxPendingPerRepo: 10 });
  await jobs.hint(Array.from({ length: 500 }, (_, i) => uri(ALICE, `d${i}`)));
  await jobs.hint([uri(BOB, "x")]);
  const { results } = await db.prepare("SELECT kind, key FROM jobs ORDER BY kind").all();
  expect(results).toEqual([
    { kind: "record", key: uri(BOB, "x") },
    { kind: "repo", key: ALICE },
  ]);
});

test("the table has a ceiling, and says how many hints it refused", async () => {
  const { jobs } = await setup({ maxPending: 2 });
  expect(await jobs.hint([uri(ALICE, "a"), uri(ALICE, "b")])).toBe(0);
  expect(await jobs.hint([uri(BOB, "a")])).toBe(1);
  expect((await jobs.stats()).refused).toBe(1);
});

test("a failing job waits longer each time and is then given up on", async () => {
  let now = 1_000_000;
  const { jobs, db } = await setup({ now: () => now, maxAttempts: 3 });
  const row = () => db.prepare("SELECT state, attempts, run_at, error FROM jobs").first<any>();
  await jobs.hint([uri(ALICE, "a")]);
  await jobs.start(
    handlers(async () => {
      throw new Error("PDS down");
    }),
  );
  await jobs.idle();
  expect(await row()).toMatchObject({ state: "queued", attempts: 1, run_at: now + 30_000 });
  // Another hint doesn't jump the queue.
  await jobs.hint([uri(ALICE, "a")]);
  await jobs.idle();
  expect(await row()).toMatchObject({ attempts: 1, run_at: now + 30_000 });
  now += 30_000;
  await jobs.idle();
  expect(await row()).toMatchObject({ attempts: 2, run_at: now + 120_000 });
  now += 120_000;
  await jobs.idle();
  expect(await row()).toMatchObject({ state: "dead", attempts: 3, error: "PDS down" });
});

test("jobs outlive the process, including one it was in the middle of", async () => {
  const { jobs, db, file } = await setup();
  await jobs.hint([uri(ALICE, "a"), uri(BOB, "b")]);
  await db.prepare("UPDATE jobs SET state = 'running' WHERE key = ?").bind(uri(ALICE, "a")).run();
  file.db.close();

  const again = new JobQueue(await migrated(file.reopen()));
  cleanup.push(() => again.stop());
  const seen: string[] = [];
  await again.start(handlers(async (key) => void seen.push(key)));
  await again.idle();
  expect(seen.sort()).toEqual([uri(ALICE, "a"), uri(BOB, "b")]);
});

test("repeating work keeps its row, with the time it asked for", async () => {
  const { jobs, db } = await setup();
  const againAt = Date.now() + 86_400_000;
  await jobs.add("reconcile", "daily", "*");
  await jobs.start({ ...handlers(noop), reconcile: async () => ({ againAt }) });
  await jobs.idle();
  expect(await db.prepare("SELECT state, run_at FROM jobs").first<any>()).toEqual({
    state: "queued",
    run_at: againAt,
  });
});
