/** The main site, put together: one database, one index, one web handler. */
import { clientKey, safeFetch, type FetchLike, type SqlDatabase } from "@igloo/platform";
import { createApi, type SiteEnv } from "./api.ts";
import { Auth } from "./auth.ts";
import { migrated } from "./db.ts";
import { Indexer } from "./indexer.ts";
import { JetstreamConsumer, type JetstreamStats, type JetstreamTuning } from "./jetstream.ts";
import { JobQueue, type JobOptions, type JobStats } from "./jobs.ts";
import { createLimiters } from "./limits.ts";
import { Moderation } from "./moderation.ts";
import type { Pages } from "./pages.ts";
import { Queries } from "./queries.ts";
import type { Settings } from "./settings.ts";
import { IndexStore } from "./store.ts";
import type { Hono } from "hono";

/** Bodies are small JSON and forms. Nothing larger has any business here. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Paths the API answers; everything else is a page. */
const API_PATHS = /^\/(?:healthz$|mcp$|api\/|xrpc\/|oauth\/)/;
/** Answers about who is signed in, or where they are being sent, are for one browser only. */
const PERSONAL = /^\/(?:oauth\/|login$|logout$|api\/admin\/)/;
const API_FORMS = new Set(["/login", "/logout"]);
/** The only bodies understood. Notably absent: multipart, which is how files arrive. */
const BODY_TYPES = /^(?:application\/json|application\/x-www-form-urlencoded)\s*(?:;|$)/i;

export type SiteStats = {
  jobs: JobStats;
  jetstream: JetstreamStats;
  index: { owners: number; datasets: number; versions: number; instances: number };
  moderation: { pending: number; openReports: number; hidden: number; blocked: number };
  memoryBytes: number;
};

export type SiteOptions = {
  /** Replaces the network in tests. */
  fetch?: FetchLike;
  pages?: Pages;
  jobs?: JobOptions;
  jetstream?: Partial<JetstreamTuning>;
};

export class Site {
  readonly jobs: JobQueue;
  readonly store: IndexStore;
  readonly moderation: Moderation;
  readonly queries: Queries;
  readonly indexer: Indexer;
  readonly jetstream: JetstreamConsumer;
  readonly limiters = createLimiters();
  readonly auth: Auth;
  readonly api: Hono<SiteEnv>;

  private constructor(
    readonly settings: Settings,
    readonly db: SqlDatabase,
    private readonly options: SiteOptions,
  ) {
    const fetch =
      options.fetch ??
      safeFetch({
        allowLoopback: settings.allowLoopback,
        trusted: [settings.plcUrl, settings.handleResolver ?? "", settings.relayUrl ?? ""],
      });
    this.jobs = new JobQueue(db, options.jobs);
    this.moderation = new Moderation(db, this.jobs, settings.adminDids, settings.limits);
    this.store = new IndexStore(db, (did) => this.moderation.limitsFor(did));
    this.queries = new Queries(db);
    this.indexer = new Indexer({
      store: this.store,
      jobs: this.jobs,
      moderation: this.moderation,
      fetch,
      settings,
    });
    this.jetstream = new JetstreamConsumer(settings.jetstream, {
      db,
      tuning: options.jetstream,
      onRecords: (uris) => this.jobs.hint(uris),
      onAccounts: (dids) => this.refreshKnown(dids),
      onGap: () => this.jobs.add("reconcile", "daily", "*"),
    });
    this.auth = new Auth(db, settings, fetch, this.limiters);
    this.api = createApi(this);
  }

  static async open(settings: Settings, db: SqlDatabase, options: SiteOptions = {}): Promise<Site> {
    return new Site(settings, await migrated(db), options);
  }

  /** Start the background work. Requests are answered with or without it. */
  async start(): Promise<void> {
    await this.jobs.start({
      record: async (uri) => {
        const outcome = await this.indexer.indexRecord(uri);
        console.log(`index: ${uri} ${outcome}`);
      },
      repo: (did) => this.indexer.indexRepo(did),
      reconcile: () => this.indexer.reconcile(),
    });
    // The row comes back after each run, so this only matters on a new database.
    const waiting = await this.db.prepare("SELECT 1 FROM jobs WHERE kind = 'reconcile'").first();
    if (!waiting) await this.jobs.add("reconcile", "daily", "*");
    await this.jetstream.start();
  }

  async stop(): Promise<void> {
    await this.jetstream.stop();
    await this.jobs.stop();
  }

  /** Answer one request. `address` is the socket's; a trusted proxy's header wins over it. */
  async fetch(incoming: Request, address?: string | null): Promise<Response> {
    const { publicUrl, clientIpHeader } = this.settings;
    const { pathname, search } = new URL(incoming.url);
    const forwarded =
      clientIpHeader && incoming.headers.get(clientIpHeader)?.split(",").at(-1)?.trim();
    const client = clientKey(forwarded || address);

    const refused = refuse(incoming);
    if (refused) return secured(refused, publicUrl);

    // Behind a proxy the request says http and an inner host; everything here
    // (OAuth, origin checks, links) means the public address.
    const request = new Request(`${publicUrl}${pathname}${search}`, incoming);
    const isApi =
      API_PATHS.test(pathname) || (request.method === "POST" && API_FORMS.has(pathname));
    const response =
      isApi || !this.options.pages
        ? await this.api.fetch(request, { client })
        : await this.options.pages.respond(request, { site: this, client });
    return secured(response, publicUrl, PERSONAL.test(pathname));
  }

  async stats(): Promise<SiteStats> {
    const count = async (from: string) =>
      (await this.db.prepare(`SELECT count(*) AS n FROM ${from}`).first<number>("n"))!;
    return {
      jobs: await this.jobs.stats(),
      jetstream: this.jetstream.stats(),
      index: {
        owners: await count("owners"),
        datasets: await count("datasets"),
        versions: await count("versions"),
        instances: await count("instances"),
      },
      moderation: {
        pending: await count(
          `(SELECT DISTINCT d.did FROM datasets d LEFT JOIN publishers p ON p.did = d.did
            WHERE ifnull(p.state, 'pending') = 'pending')`,
        ),
        openReports: await count("reports WHERE closed_at IS NULL"),
        hidden: await count("hidden_datasets"),
        blocked: await count("publishers WHERE state = 'blocked'"),
      },
      memoryBytes: process.memoryUsage().rss,
    };
  }

  /** Accounts that changed: only owners already in the index matter here. */
  private async refreshKnown(dids: string[]): Promise<void> {
    const { results } = await this.db
      .prepare("SELECT did FROM owners WHERE did IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(dids))
      .all<{ did: string }>();
    for (const { did } of results) await this.jobs.add("repo", did, did);
  }
}

/** Turn away anything shaped like an upload, whatever the path. */
function refuse(request: Request): Response | null {
  const { method } = request;
  if (!["GET", "HEAD", "POST", "OPTIONS", "DELETE"].includes(method)) {
    return Response.json(
      { error: "MethodNotAllowed", message: "This site takes no uploads" },
      { status: 405 },
    );
  }
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return Response.json({ error: "TooLarge", message: "Request too large" }, { status: 413 });
  }
  const type = request.headers.get("content-type");
  if (type && !BODY_TYPES.test(type)) {
    return Response.json(
      { error: "UnsupportedMediaType", message: "This site takes no files" },
      { status: 415 },
    );
  }
  return null;
}

function secured(response: Response, publicUrl: string, personal = false): Response {
  const headers = new Headers(response.headers);
  if (personal) headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("x-frame-options", "DENY");
  if (publicUrl.startsWith("https:")) {
    headers.set("strict-transport-security", "max-age=31536000");
  } else {
    // A site on this machine may read files from an instance on this machine.
    const policy = headers.get("content-security-policy");
    if (policy) {
      headers.set(
        "content-security-policy",
        policy.replace("connect-src ", "connect-src http://localhost:* http://127.0.0.1:* "),
      );
    }
  }
  return new Response(response.body, { status: response.status, headers });
}
