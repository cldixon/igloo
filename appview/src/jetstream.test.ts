import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { COLLECTIONS, NSID } from "@igloo/lexicon";
import { getSetting, setSetting } from "@igloo/platform";
import { createTestDb } from "@igloo/platform/testing";
import type { Server, ServerWebSocket } from "bun";
import { migrated } from "./db.ts";
import {
  JetstreamConsumer,
  assertOwnCollections,
  parseMessage,
  subscribeUrl,
  type JetstreamDeps,
  type JetstreamTuning,
} from "./jetstream.ts";
import { readSettings } from "./settings.ts";
import { ALICE, BOB, testSettings } from "./test/network.ts";

/** A Jetstream server that sends only what a test tells it to. */
class FakeJetstream {
  urls: URL[] = [];
  sockets = new Set<ServerWebSocket<unknown>>();
  onOpen: (ws: ServerWebSocket<unknown>) => void = () => {};
  private readonly server: Server<unknown>;

  constructor() {
    this.server = Bun.serve({
      port: 0,
      fetch: (request, server) => {
        this.urls.push(new URL(request.url));
        return server.upgrade(request, { data: {} })
          ? undefined
          : new Response("expected a WebSocket", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.sockets.add(ws);
          this.onOpen(ws);
        },
        close: (ws) => void this.sockets.delete(ws),
        message() {},
      },
    });
  }
  get url() {
    return `ws://127.0.0.1:${this.server.port}/subscribe`;
  }
  send(event: unknown) {
    const text = typeof event === "string" ? event : JSON.stringify(event);
    for (const ws of this.sockets) ws.send(text);
  }
  dropAll() {
    for (const ws of this.sockets) ws.close();
  }
  stop() {
    return this.server.stop(true);
  }
}

const HOUR_US = 3_600_000_000;
const nowUs = () => Date.now() * 1000;
const commit = (
  rkey: string,
  timeUs = nowUs(),
  collection: string = NSID.dataset,
  did = ALICE,
) => ({
  did,
  time_us: timeUs,
  kind: "commit",
  commit: { operation: "create", collection, rkey, record: { secret: "not stored" } },
});
const uri = (rkey: string) => `at://${ALICE}/${NSID.dataset}/${rkey}`;

let fake: FakeJetstream;
let db: Awaited<ReturnType<typeof createTestDb>>["db"];
let dispose: () => Promise<void>;
let consumers: JetstreamConsumer[];
let records: string[];
let accounts: string[];
let gaps: number;

beforeEach(async () => {
  fake = new FakeJetstream();
  ({ db, dispose } = await createTestDb());
  await migrated(db);
  consumers = [];
  records = [];
  accounts = [];
  gaps = 0;
});
afterEach(async () => {
  for (const consumer of consumers) await consumer.stop();
  await fake.stop();
  await dispose();
});

function consumer(
  {
    env = {},
    collections,
    ...deps
  }: Partial<JetstreamDeps> & { env?: Record<string, string>; collections?: string[] } = {},
  tuning: Partial<JetstreamTuning> = {},
) {
  const { jetstream } = testSettings({
    IGLOO_JETSTREAM: "on",
    IGLOO_JETSTREAM_URL: fake.url,
    ...env,
  });
  const made = new JetstreamConsumer(
    { ...jetstream, ...(collections ? { collections } : {}) },
    {
      db,
      onRecords: async (uris) => {
        records.push(...uris);
        return 0;
      },
      onAccounts: async (dids) => void accounts.push(...dids),
      onGap: async () => void gaps++,
      tuning: { flushMs: 5, saveCursorMs: 0, backoffMinMs: 5, backoffMaxMs: 40, ...tuning },
      ...deps,
    },
  );
  consumers.push(made);
  return made;
}

async function until(condition: () => unknown, what = "condition") {
  const deadline = Date.now() + 3000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(3);
  }
}
const connected = (c: JetstreamConsumer) =>
  until(() => c.stats().state === "connected" && fake.sockets.size === 1, "a connection");

describe("what it asks for", () => {
  test("is off unless switched on, exactly", async () => {
    for (const value of [undefined, "", "1", "true", "ON", "off"]) {
      const env = { IGLOO_PUBLIC_URL: "https://x.test", IGLOO_SECRET: "s".repeat(32) };
      expect(readSettings({ ...env, IGLOO_JETSTREAM: value }).jetstream.enabled).toBe(false);
    }
    const off = consumer({ env: { IGLOO_JETSTREAM: "off" } });
    await off.start();
    await Bun.sleep(20);
    expect(fake.urls).toHaveLength(0);
    expect(off.stats().state).toBe("off");
  });

  test("refuses to start with no collections, or any that aren't igloo's", async () => {
    for (const collections of [
      [],
      ["app.bsky.feed.post"],
      [NSID.dataset, "app.bsky.feed.post"],
      ["*"],
      ["dev.cldixon.igloo.*"],
      ["dev.cldixon.igloox.dataset"],
      [""],
    ]) {
      await expect(consumer({ collections }).start()).rejects.toThrow("refusing");
      expect(() => assertOwnCollections(collections)).toThrow();
      expect(() => subscribeUrl({ url: fake.url, collections }, null)).toThrow();
    }
    expect(fake.urls).toHaveLength(0);
  });

  test("asks for igloo's collections only, whatever the setting's URL carries", async () => {
    await connected(
      await (async () => {
        const c = consumer({
          env: { IGLOO_JETSTREAM_URL: `${fake.url}?wantedCollections=app.bsky.feed.post&cursor=1` },
        });
        await c.start();
        return c;
      })(),
    );
    const { searchParams } = fake.urls[0]!;
    expect(searchParams.getAll("wantedCollections")).toEqual([...COLLECTIONS]);
    expect(searchParams.has("cursor")).toBe(false);
    expect(searchParams.has("compress")).toBe(false);
    expect(Number(searchParams.get("maxMessageSizeBytes"))).toBeGreaterThan(0);
  });

  test("on the newer endpoint, asks for commits only", () => {
    const url = new URL(
      subscribeUrl(
        {
          url: "wss://jetstream.test/xrpc/network.bsky.jetstream.subscribeEvents",
          collections: COLLECTIONS,
        },
        123,
      ),
    );
    expect(url.searchParams.getAll("kinds")).toEqual(["commit"]);
    expect(url.searchParams.getAll("collections")).toEqual([...COLLECTIONS]);
    // That endpoint refuses the older name rather than ignoring it.
    expect(url.searchParams.has("wantedCollections")).toBe(false);
  });

  test("the default endpoint is the one that can leave everyone else out", () => {
    const { jetstream } = readSettings({
      IGLOO_PUBLIC_URL: "https://site.test",
      IGLOO_SECRET: "s".repeat(32),
    });
    const url = new URL(subscribeUrl(jetstream, null));
    expect(url.searchParams.getAll("kinds")).toEqual(["commit"]);
    expect(url.searchParams.getAll("collections")).toEqual([...COLLECTIONS]);
  });

  test("runs once per process", async () => {
    const first = consumer();
    await first.start();
    await expect(consumer().start()).rejects.toThrow("already running");
    await first.stop();
    await consumer().start();
  });
});

describe("events", () => {
  test("only queue a re-fetch, once per record; nothing else is kept", async () => {
    const c = consumer({}, { flushMs: 50 });
    await c.start();
    await connected(c);
    fake.send(commit("a"));
    fake.send(commit("a"));
    fake.send(commit("b"));
    fake.send({ did: BOB, time_us: nowUs(), kind: "identity", identity: {} });
    await until(() => records.length > 0 && accounts.length > 0);
    expect(records).toEqual([uri("a"), uri("b")]);
    expect(accounts).toEqual([BOB]);
    expect(c.stats()).toMatchObject({ events: 4, records: 3, dropped: 0 });
    const stored = await db.prepare("SELECT key, value FROM settings").all();
    expect(JSON.stringify(stored.results)).not.toContain("not stored");
  });

  test("unreadable messages are counted and ignored", async () => {
    const c = consumer();
    await c.start();
    await connected(c);
    for (const text of ["", "nonsense", "null", "[]", '{"kind":"commit"}', '{"payload":{}}']) {
      fake.send(text);
    }
    fake.send(commit("a"));
    await until(() => records.length === 1);
    expect(c.stats()).toMatchObject({ state: "connected", events: 7 });
  });

  test("reads the newer endpoint's framing", () => {
    expect(
      parseMessage(
        JSON.stringify({
          $type: "message",
          payload: {
            $type: "network.bsky.jetstream.subscribeEvents#commit",
            did: ALICE,
            collection: NSID.dataset,
            rkey: "a",
            time: "2026-12-23T20:45:03.743288Z",
          },
        }),
      ),
    ).toEqual({
      did: ALICE,
      kind: "commit",
      collection: NSID.dataset,
      rkey: "a",
      timeUs: Date.parse("2026-12-23T20:45:03.743Z") * 1000,
    });
  });

  test("a burst past the queue's size is dropped and counted, not held", async () => {
    const c = consumer({}, { maxQueue: 10, flushMs: 100 });
    await c.start();
    await connected(c);
    for (let i = 0; i < 25; i++) fake.send(commit(`d${i}`));
    await until(() => records.length > 0);
    expect(records).toHaveLength(10);
    expect(c.stats().dropped).toBe(15);
  });

  test("a failed hand-over is tried again before the cursor moves", async () => {
    let failing = true;
    const c = consumer({
      onRecords: async (uris) => {
        if (failing) throw new Error("disk full");
        records.push(...uris);
        return 0;
      },
    });
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    await c.start();
    await connected(c);
    fake.send(commit("a"));
    await until(() => quiet.mock.calls.length > 1);
    expect(await getSetting(db, "jetstream_cursor")).toBeNull();
    failing = false;
    await until(() => records.length === 1);
    await until(() => getSetting(db, "jetstream_cursor"));
    quiet.mockRestore();
  });

  test("a line with events and bytes is logged on a schedule", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const c = consumer({}, { logMs: 30 });
    await c.start();
    await connected(c);
    fake.send(commit("a"));
    await until(() => log.mock.calls.some(([line]) => /1 events, [1-9]\d* bytes/.test(line)));
    log.mockRestore();
  });
});

describe("the cursor", () => {
  test("is saved, and a restart resumes from a little before it", async () => {
    const at = nowUs() - HOUR_US;
    const first = consumer();
    await first.start();
    await connected(first);
    fake.send(commit("a", at));
    await until(async () => (await getSetting(db, "jetstream_cursor")) === String(at));
    await first.stop();

    await consumer().start();
    await until(() => fake.urls.length === 2);
    expect(Number(fake.urls[1]!.searchParams.get("cursor"))).toBe(at - 5_000_000);
    expect(gaps).toBe(0);
  });

  test("older than a day jumps forward and leaves the gap to a reconcile", async () => {
    await setSetting(db, "jetstream_cursor", String(nowUs() - 72 * HOUR_US));
    await consumer().start();
    await until(() => fake.urls.length === 1);
    const age = nowUs() - Number(fake.urls[0]!.searchParams.get("cursor"));
    expect(age).toBeLessThanOrEqual(24 * HOUR_US + 5_000_000);
    expect(age).toBeGreaterThan(23 * HOUR_US);
    expect(gaps).toBe(1);
  });

  test("never runs ahead of the clock, whatever an event claims", async () => {
    const c = consumer();
    await c.start();
    await connected(c);
    fake.send(commit("a", nowUs() + 1000 * HOUR_US));
    await until(() => getSetting(db, "jetstream_cursor"));
    expect(Number(await getSetting(db, "jetstream_cursor"))).toBeLessThanOrEqual(nowUs());
  });
});

describe("reconnecting", () => {
  test("waits longer each time, with jitter, up to a cap", async () => {
    const waits: number[] = [];
    const warn = spyOn(console, "warn").mockImplementation((line: string) => {
      const match = /again in ([\d.]+) s/.exec(line);
      if (match) waits.push(Number(match[1]) * 1000);
    });
    fake.onOpen = (ws) => ws.close();
    // random() = 1 gives the longest wait of each step.
    const c = consumer({ random: () => 1 }, { backoffMinMs: 100, backoffMaxMs: 400 });
    await c.start();
    await until(() => waits.length >= 4);
    expect(waits.slice(0, 4)).toEqual([100, 200, 400, 400]);
    await c.stop();
    const tried = fake.urls.length;
    await Bun.sleep(450);
    expect(fake.urls).toHaveLength(tried);
    warn.mockRestore();
  });

  test("a dropped connection comes back and carries on", async () => {
    const c = consumer();
    await c.start();
    await connected(c);
    fake.dropAll();
    await until(() => c.stats().connects === 2 && fake.sockets.size === 1);
    fake.send(commit("after"));
    await until(() => records.includes(uri("after")));
  });

  test("silence counts as a dead connection", async () => {
    const c = consumer({}, { silenceMs: 40 });
    await c.start();
    await until(() => c.stats().connects >= 2);
    // The quiet stretch isn't replayed again and again.
    expect(fake.urls.at(-1)!.searchParams.has("cursor")).toBe(true);
    expect(gaps).toBe(0);
  });
});

describe("the guard", () => {
  let error: ReturnType<typeof spyOn>;
  beforeEach(() => {
    error = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => error.mockRestore());

  async function staysOff(c: JetstreamConsumer) {
    await until(() => c.stats().state === "tripped" && fake.sockets.size === 0, "the guard");
    const { events } = c.stats();
    const tried = fake.urls.length;
    await Bun.sleep(100);
    expect(fake.urls).toHaveLength(tried);
    expect(c.stats().events).toBe(events);
    expect(String(error.mock.calls.at(-1)![0])).toContain("DISCONNECTED FOR GOOD");
  }

  test("one event for a collection nobody asked for disconnects until a restart", async () => {
    const c = consumer();
    await c.start();
    await connected(c);
    fake.send(commit("a"));
    fake.send(commit("3k", nowUs(), "app.bsky.feed.post"));
    fake.send(commit("b"));
    await staysOff(c);
    expect(c.stats().tripped).toContain("app.bsky.feed.post");
    // What was asked for and arrived before is still handed over.
    expect(records).toEqual([uri("a")]);
    await expect(c.start()).rejects.toThrow("already running");
  });

  const identity = (timeUs: number, padding = 1000) => ({
    did: BOB,
    time_us: timeUs,
    kind: "identity",
    identity: { padding: "x".repeat(padding) },
  });

  test("more bytes than the ceiling allows disconnects until a restart", async () => {
    // 1 KB/s over a minute is 60 KB.
    const c = consumer({ env: { IGLOO_JETSTREAM_MAX_KBPS: "1" } });
    await c.start();
    await connected(c);
    for (let i = 0; i < 40; i++) fake.send(identity(nowUs()));
    await until(() => c.stats().events === 40);
    expect(c.stats().state).toBe("connected");
    for (let i = 0; i < 40; i++) fake.send(identity(nowUs()));
    await staysOff(c);
    expect(c.stats().tripped).toContain("1 KB/s");
    expect(c.stats().bytes).toBeLessThan(63 * 1024);
  });

  test("unreadable bytes count towards the ceiling too", async () => {
    const c = consumer({ env: { IGLOO_JETSTREAM_MAX_KBPS: "1" } });
    await c.start();
    await connected(c);
    for (let i = 0; i < 80; i++) fake.send("x".repeat(1000));
    await staysOff(c);
  });

  test("catching up after a gap is measured against the time it covers", async () => {
    const start = nowUs() - HOUR_US;
    await setSetting(db, "jetstream_cursor", String(start));
    const c = consumer({ env: { IGLOO_JETSTREAM_MAX_KBPS: "1" } });
    await c.start();
    await connected(c);
    // Two hundred KB at once, but spread over the hour that was missed.
    for (let i = 0; i < 200; i++) fake.send(identity(start + (i * HOUR_US) / 200));
    await until(() => c.stats().events === 200);
    expect(c.stats().state).toBe("connected");
    // The same amount with no time passing is a flood.
    for (let i = 0; i < 200; i++) fake.send(identity(nowUs()));
    await staysOff(c);
  });
});
