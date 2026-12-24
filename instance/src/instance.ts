/** Everything the routes work with, made once at start. */
import {
  isLoopback,
  safeFetch,
  sealer,
  type FetchLike,
  type OAuthClient,
  type SqlDatabase,
} from "@igloo/platform";
import { checkDelegation } from "@igloo/spaces";
import type { ConnectionOpener, Storage } from "@igloo/storage";
import pkg from "../package.json";
import { getAccount, getOwner } from "./auth/accounts.ts";
import { oauthClient } from "./auth/oauth.ts";
import { SetupCode } from "./auth/setup-code.ts";
import { Background, Queue } from "./background.ts";
import { createLimits, type Limits } from "./client.ts";
import type { AskModel } from "./data/draft.ts";
import { findPublished } from "./db/datasets.ts";
import { migrated } from "./db/migrations.ts";
import { GateLog } from "./gate-log.ts";
import { createGate } from "./gate/index.ts";
import { createIdentity, type Identity } from "./identity.ts";
import type { Settings } from "./settings.ts";
import type { RebuildResult } from "./shared/types.ts";
import { instanceStorage } from "./storage.ts";
import { Mutex } from "./util.ts";

export const SOFTWARE: string = pkg.version;

export type Instance = {
  settings: Settings;
  db: SqlDatabase;
  askModel?: AskModel;
  storage: Storage;
  identity: Identity;
  /** For addresses that people other than the operator choose, such as a PDS. */
  fetch: FetchLike;
  limits: Limits;
  oauth(): Promise<OAuthClient>;
  setupCode: SetupCode;
  gate: ReturnType<typeof createGate>;
  gateLog: GateLog;
  /** One change to a dataset's records at a time. */
  locks: Mutex;
  background: Background;
  /** Hashing and measuring files. */
  jobs: Queue;
  /** The files those jobs are on, by id. */
  processing: Map<string, Promise<void>>;
  rebuilds: Map<string, { result: RebuildResult; done: Promise<RebuildResult> }>;
};

/** What differs between the places an instance can run. */
export type Host = {
  /** Reaches the bucket. */
  opener: ConnectionOpener;
  /** Asks an AI model to draft a dataset's prose. Absent: no drafts. */
  askModel?: AskModel;
  /** Verified manifests kept in memory. */
  cacheBytes?: number;
};

export type Overrides = {
  /** For tests that watch what is stored. */
  wrapStorage?(storage: Storage): Storage;
};

export async function createInstance(
  settings: Settings,
  database: SqlDatabase,
  host: Host,
  { wrapStorage = (s) => s }: Overrides = {},
): Promise<Instance> {
  const db = await migrated(database);
  sealer(settings.secret); // Refuses a secret that is too short.
  const storage = wrapStorage(
    instanceStorage(settings, host.opener, async (did) =>
      settings.mode === "single"
        ? did === (await getOwner(db))
        : (await getAccount(db, did)) !== null,
    ),
  );
  const fetch = safeFetch({
    allowLoopback: isLoopback(settings.publicUrl),
    trusted: [settings.plcUrl, settings.handleResolver, ...settings.trustedOrigins].filter(
      (origin) => origin !== undefined,
    ),
  });
  const identity = createIdentity({ ...settings, fetch });
  const gateLog = new GateLog(db);
  const gate = createGate({
    published: (owner, dataset) => findPublished(db, owner, dataset),
    readers: storage.readers,
    resolvePds: async (did) => (await identity.resolve(did)).pds,
    checkDelegation: async (request) => {
      const result = await checkDelegation({ ...request, fetch });
      // Perhaps the owner moved to another PDS. Look again next time.
      if (!result.ok && result.reason === "Unavailable") identity.forget(request.ownerDid);
      return result;
    },
    info: async () => {
      const owner = settings.mode === "single" ? await getOwner(db) : null;
      return {
        igloo: 1,
        software: SOFTWARE,
        mode: settings.mode,
        ...(owner && { owner }),
        uploads: settings.uploads && !settings.bucket.readOnly,
      };
    },
    log: (decision) => gateLog.add(decision),
    linkSeconds: settings.linkSeconds,
    stream: settings.stream,
    cacheBytes: host.cacheBytes,
  });
  return {
    settings,
    db,
    askModel: host.askModel,
    storage,
    identity,
    fetch,
    limits: createLimits(),
    oauth: () => oauthClient(db, settings, fetch),
    setupCode: new SetupCode(settings.setupCode),
    gate,
    gateLog,
    locks: new Mutex(),
    background: new Background(),
    jobs: new Queue(2),
    processing: new Map(),
    rebuilds: new Map(),
  };
}
