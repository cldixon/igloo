import { NSID, instanceRkey, versionRkey, type DatasetRecord } from "@igloo/lexicon";
import type { SqliteDatabase } from "@igloo/platform/sqlite";
import { createTestDb } from "@igloo/platform/testing";
import type { JobOptions } from "../jobs.ts";
import { readSettings, type Settings } from "../settings.ts";
import { Site, type SiteOptions } from "../site.ts";

/**
 * A fake AT Protocol network behind one fetch: a PLC directory, PDSes holding
 * records, a relay, and handles.
 */
export class FakeNetwork {
  /** did -> PDS origin and claimed handle */
  accounts = new Map<string, { pds: string; handle: string }>();
  /** handle -> the DID it resolves to */
  handles = new Map<string, string>();
  records = new Map<string, { cid: string; value: unknown }>();
  /** Hosts that answer 503. */
  down = new Set<string>();
  /** Accounts whose PDS says they are gone. */
  gone = new Set<string>();
  calls: string[] = [];
  private cids = 0;

  addAccount(did: string, handle: string, pds = "https://pds.example.com") {
    this.accounts.set(did, { pds, handle });
    this.handles.set(handle, did);
  }

  put(did: string, collection: string, rkey: string, value: unknown): string {
    const uri = `at://${did}/${collection}/${rkey}`;
    this.records.set(uri, { cid: `bafycid${++this.cids}`, value });
    return uri;
  }

  /** Version records and the dataset record that calls the last one latest. */
  publish(did: string, slug: string, overrides: Partial<DatasetRecord> = {}, versions = 1) {
    let latest;
    for (let n = 1; n <= versions; n++) {
      const version = versionRecord(slug, n);
      latest = { version: n, manifest: version.manifest, createdAt: version.createdAt };
      this.put(did, NSID.version, versionRkey(slug, n), version);
    }
    return this.put(did, NSID.dataset, slug, datasetRecord(slug, { latest, ...overrides }));
  }

  delete(uri: string) {
    this.records.delete(uri);
  }

  fetch = async (input: Request | string | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.calls.push(url.toString());
    if (this.down.has(url.host)) return new Response("unavailable", { status: 503 });
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    const q = url.searchParams;

    if (url.host === "plc.directory") {
      const did = decodeURIComponent(url.pathname.slice(1));
      const account = this.accounts.get(did);
      if (!account) return json({ message: "DID not registered" }, 404);
      return json({
        id: did,
        alsoKnownAs: [`at://${account.handle}`],
        service: [
          {
            id: "#atproto_pds",
            type: "AtprotoPersonalDataServer",
            serviceEndpoint: account.pds,
          },
        ],
      });
    }
    if (url.pathname === "/xrpc/com.atproto.identity.resolveHandle") {
      const did = this.handles.get(q.get("handle")!);
      return did ? json({ did }) : json({ error: "InvalidRequest" }, 400);
    }
    const repo = q.get("repo");
    if (repo && this.gone.has(repo)) return json({ error: "RepoDeactivated" }, 400);
    if (url.pathname === "/xrpc/com.atproto.repo.getRecord") {
      const uri = `at://${repo}/${q.get("collection")}/${q.get("rkey")}`;
      const record = this.records.get(uri);
      return record ? json({ uri, ...record }) : json({ error: "RecordNotFound" }, 400);
    }
    if (url.pathname === "/xrpc/com.atproto.repo.listRecords") {
      const prefix = `at://${repo}/${q.get("collection")}/`;
      const all = [...this.records].filter(([uri]) => uri.startsWith(prefix));
      const start = Number(q.get("cursor") ?? 0);
      const end = start + Number(q.get("limit"));
      return json({
        records: all.slice(start, end).map(([uri, r]) => ({ uri, ...r })),
        ...(end < all.length ? { cursor: String(end) } : {}),
      });
    }
    if (url.pathname === "/xrpc/com.atproto.sync.listReposByCollection") {
      const dids = [...this.records.keys()]
        .filter((uri) => uri.split("/")[3] === q.get("collection"))
        .map((uri) => uri.split("/")[2]!);
      return json({ repos: [...new Set(dids)].map((did) => ({ did })) });
    }
    return new Response("not found", { status: 404 });
  };
}

export const ALICE = "did:plc:aliceaaaaaaaaaaaaaaaaaaa";
export const BOB = "did:plc:bobbbbbbbbbbbbbbbbbbbbbb";
export const ADMIN = "did:plc:adminaaaaaaaaaaaaaaaaaaa";

export const hashOf = (n: number) => n.toString(16).padStart(64, "a");

export function datasetRecord(name: string, overrides: Partial<DatasetRecord> = {}) {
  return {
    $type: NSID.dataset,
    name,
    title: `Title of ${name}`,
    locations: [{ type: "gate", url: "https://data.alice.test" }],
    createdAt: "2026-10-02T18:12:00Z",
    ...overrides,
  };
}

export function versionRecord(dataset: string, version: number, overrides = {}) {
  return {
    $type: NSID.version,
    dataset,
    version,
    manifest: { sha256: hashOf(version), size: 1234 },
    files: 2,
    bytes: 2048,
    rows: 10,
    formats: ["parquet"],
    columns: [
      { name: "site", type: "VARCHAR" },
      { name: "flow", type: "DOUBLE" },
    ],
    createdAt: "2026-10-02T18:12:00Z",
    ...overrides,
  };
}

export function instanceRecord(url = "https://data.alice.test", name = "Alice's igloo") {
  return { $type: NSID.instance, url, name, createdAt: "2026-10-01T00:00:00Z" };
}
export const instanceKey = instanceRkey;

export function testSettings(env: Record<string, string> = {}): Settings {
  return readSettings({
    IGLOO_PUBLIC_URL: "https://site.test",
    IGLOO_SECRET: "s".repeat(32),
    IGLOO_ADMIN_DIDS: ADMIN,
    IGLOO_REPORT_EMAIL: "reports@site.test",
    ...env,
  });
}

/** A whole site on an in-memory database and a fake network. */
export async function testSite(
  env: Record<string, string> = {},
  options: SiteOptions & { net?: FakeNetwork } = {},
) {
  const net = options.net ?? new FakeNetwork();
  const { db, dispose } = await createTestDb();
  // No wait before a retry: idle() only waits for what is due, so a retry due a moment later could
  // still be pending when a test looks.
  const jobs: JobOptions = { settleMs: 1, backoffMs: () => 0, ...options.jobs };
  const site = await Site.open(testSettings(env), db, { fetch: net.fetch, ...options, jobs });
  return {
    net,
    site,
    db: db as SqliteDatabase,
    /** Look at the whole network, as the daily run does, and wait for the work. */
    async rebuild() {
      await site.jobs.add("reconcile", "daily", "*");
      await site.jobs.idle();
    },
    get: async (path: string, init?: RequestInit) =>
      site.fetch(new Request(`http://inner:8080${path}`, init), "203.0.113.7"),
    async dispose() {
      await site.stop();
      await dispose();
    },
  };
}
export type TestSite = Awaited<ReturnType<typeof testSite>>;
