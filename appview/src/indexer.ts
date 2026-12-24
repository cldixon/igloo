/**
 * Bringing the index up to date with the network.
 *
 * Hints only name a record. What is indexed always comes from the owner's own
 * PDS, whose address comes from the owner's DID document. Only public repo
 * records are ever read.
 */
import {
  COLLECTIONS,
  NSID,
  instanceRkey,
  isHandle,
  parseAtUri,
  parseVersionRkey,
  validateDataset,
  validateInstance,
  validateVersion,
  versionRkey,
  formatAtUri,
  type ValidationResult,
} from "@igloo/lexicon";
import {
  IdentityError,
  XrpcError,
  createHandleResolver,
  getRecord,
  resolveDid,
  xrpcGet,
  type FetchLike,
  type RecordResponse,
  type ResolvedIdentity,
} from "@igloo/platform";
import type { JobQueue } from "./jobs.ts";
import type { Moderation } from "./moderation.ts";
import type { Settings } from "./settings.ts";
import type { IndexStore } from "./store.ts";

const HOUR = 3_600_000;
const RECONCILE_EVERY_MS = 24 * HOUR;
/** A record hint refreshes the owner's handle and profile when they are older than this. */
const PROFILE_FRESH_MS = 6 * HOUR;
/** New repos taken from the relay per reconcile. */
const MAX_DISCOVERED = 10_000;
/** Room for the longest README and 2,000 columns. */
const RECORD_BYTES = 256 * 1024;

export type Outcome = "indexed" | "deleted" | "invalid" | "ignored" | "over limit";

type Entry = { collection: string; rkey: string };
type Parsed = { ok: true; save: (cid: string) => Promise<boolean> } | { ok: false; why: string };

/** XRPC errors that mean the whole account is gone, not that its server is having trouble. */
const REPO_GONE = new Set([
  "RepoNotFound",
  "RepoDeactivated",
  "RepoTakendown",
  "RepoSuspended",
  "AccountDeactivated",
  "AccountTakedown",
]);

const isRepoGone = (error: unknown) =>
  error instanceof XrpcError && error.error !== undefined && REPO_GONE.has(error.error);

export class Indexer {
  private readonly handles;

  constructor(
    private readonly deps: {
      store: IndexStore;
      jobs: JobQueue;
      moderation: Moderation;
      /** For addresses strangers choose (see net.ts). */
      fetch: FetchLike;
      settings: Pick<Settings, "plcUrl" | "handleResolver" | "relayUrl">;
    },
  ) {
    this.handles = createHandleResolver({
      fetch: deps.fetch,
      handleResolverUrl: deps.settings.handleResolver ?? undefined,
    });
  }

  /** Re-fetch one record. Throws when the network is at fault, so the job is retried. */
  async indexRecord(uri: string): Promise<Outcome> {
    const parsed = parseAtUri(uri);
    if (!parsed || !(COLLECTIONS as readonly string[]).includes(parsed.collection)) {
      return "ignored";
    }
    const { did } = parsed;
    const { store, moderation } = this.deps;
    if ((await moderation.state(did)) === "blocked" && !(await this.isIndexed(did, parsed))) {
      return "ignored"; // Changes to what is already here still count, above all deletions.
    }
    const identity = await this.resolve(did);
    if (!identity) {
      await store.deleteOwner(did);
      return "deleted";
    }
    const found = await getRecord(identity.pds, did, parsed.collection, parsed.rkey, {
      fetch: this.deps.fetch,
    });
    if (!found) {
      await this.remove(did, parsed);
      await store.pruneOwner(did);
      return "deleted";
    }
    const record = this.parse(did, parsed, found.value);
    if (!record.ok) {
      await this.remove(did, parsed);
      return "invalid";
    }
    const owner = await store.owner(did);
    if (!owner && !(await moderation.hasRoomFor(did))) return "over limit";
    if (!owner || Date.now() - owner.refreshedAt > PROFILE_FRESH_MS) {
      await this.refreshOwner(identity);
    }
    if (!(await record.save(found.cid))) {
      await store.pruneOwner(did);
      return "over limit";
    }
    await this.askForMissing(did, parsed, found.value);
    return "indexed";
  }

  /** Make the index match one repo: every record in it, and nothing else. */
  async indexRepo(did: string): Promise<void> {
    const { store, moderation } = this.deps;
    if ((await moderation.state(did)) === "blocked") return;
    const identity = await this.resolve(did);
    if (!identity) return store.deleteOwner(did);
    if (!(await store.owner(did)) && !(await moderation.hasRoomFor(did))) return;

    const { datasetsPerOwner, versionsPerOwner } = await moderation.limitsFor(did);
    let listed;
    try {
      listed = {
        datasets: await this.list(identity, NSID.dataset, datasetsPerOwner),
        versions: await this.list(identity, NSID.version, versionsPerOwner),
        instances: await this.list(identity, NSID.instance, 20),
      };
    } catch (error) {
      if (isRepoGone(error)) return store.deleteOwner(did);
      throw error;
    }

    const indexed = await store.indexed(did);
    let refreshed = false;
    for (const [name, collection] of [
      ["datasets", NSID.dataset],
      ["versions", NSID.version],
      ["instances", NSID.instance],
    ] as const) {
      const { records, complete } = listed[name];
      const kept = new Set<string>();
      for (const found of records) {
        const uri = parseAtUri(found.uri);
        // The list comes from the PDS, so it is held to the same rules as a hint.
        if (!uri || uri.did !== did || uri.collection !== collection) continue;
        const record = this.parse(did, uri, found.value);
        if (!record.ok) continue;
        kept.add(uri.rkey);
        if (indexed[name].get(uri.rkey) === found.cid) continue;
        if (!refreshed) {
          await this.refreshOwner(identity);
          refreshed = true;
        }
        await record.save(found.cid);
      }
      if (!complete) continue;
      for (const rkey of indexed[name].keys()) {
        if (!kept.has(rkey)) await this.remove(did, { collection, rkey });
      }
    }
    if (!refreshed && (await store.owner(did))) await this.refreshOwner(identity);
    await store.pruneOwner(did);
  }

  /**
   * Walk every known owner, and any repo the relay says holds igloo records.
   * On an empty index this is the backfill. Runs once a day.
   */
  async reconcile(): Promise<{ againAt: number }> {
    const { store, jobs } = this.deps;
    await jobs.forgetDead();
    const dids = new Set(await store.ownerDids());
    const known = dids.size;
    let next = RECONCILE_EVERY_MS;
    try {
      for (const did of await this.discover()) dids.add(did);
    } catch (error) {
      // Known owners are still walked; the relay is asked again before long.
      next = HOUR;
      console.warn(
        `reconcile: the relay didn't answer: ${error instanceof Error ? error.message : error}`,
      );
    }
    for (const did of dids) await jobs.add("repo", did, did);
    console.log(`reconcile: ${known} known owners, ${dids.size - known} new repos to look at`);
    return { againAt: Date.now() + next };
  }

  private async discover(): Promise<Set<string>> {
    const found = new Set<string>();
    const { relayUrl } = this.deps.settings;
    if (!relayUrl) return found;
    for (const collection of COLLECTIONS) {
      let cursor: string | undefined;
      do {
        const page = await xrpcGet<{ repos: { did: string }[]; cursor?: string }>(
          relayUrl,
          "com.atproto.sync.listReposByCollection",
          { collection, limit: 1000, cursor },
          { fetch: this.deps.fetch },
        );
        for (const { did } of page.repos) found.add(did);
        cursor = page.repos.length > 0 ? page.cursor : undefined;
      } while (cursor && found.size < MAX_DISCOVERED);
    }
    return found;
  }

  /** The owner's PDS, or null when the account no longer exists. */
  private async resolve(did: string): Promise<ResolvedIdentity | null> {
    try {
      return await resolveDid(did, {
        plcDirectory: this.deps.settings.plcUrl,
        fetch: this.deps.fetch,
      });
    } catch (error) {
      // Only the PLC directory can say so. A did:web host may just be down.
      if (
        error instanceof IdentityError &&
        did.startsWith("did:plc:") &&
        (error.status === 404 || error.status === 410)
      ) {
        return null;
      }
      throw error;
    }
  }

  /** Name, handle and avatar. A failure here never stops a record being indexed. */
  private async refreshOwner({ did, pds, handle }: ResolvedIdentity): Promise<void> {
    const before = await this.deps.store.owner(did);
    let profile: { displayName: string | null; avatar: string | null } = {
      displayName: before?.displayName ?? null,
      avatar: before?.avatar ?? null,
    };
    try {
      const found = await getRecord(pds, did, "app.bsky.actor.profile", "self", {
        fetch: this.deps.fetch,
      });
      profile = readProfile(did, found?.value);
    } catch (error) {
      console.warn(`No profile for ${did}: ${error instanceof Error ? error.message : error}`);
    }
    await this.deps.store.saveOwner({
      did,
      pds,
      handle: await this.verifyHandle(did, handle, before?.handle ?? null),
      ...profile,
    });
  }

  /**
   * The DID document claims a handle; it counts only if the handle points back.
   * One verified before is kept while it can't be looked up, so that a DNS
   * hiccup doesn't rename someone's datasets. Pointing elsewhere ends it.
   */
  private async verifyHandle(
    did: string,
    claimed: string | null,
    before: string | null,
  ): Promise<string | null> {
    if (!claimed || !isHandle(claimed)) return null;
    const handle = claimed.toLowerCase();
    const found = await this.handles.resolve(handle);
    return found === did || (found === null && before === handle) ? handle : null;
  }

  /** Records of one collection, up to the limit (and a page over, so it can be applied). */
  private async list(
    { did, pds }: ResolvedIdentity,
    collection: string,
    limit: number,
  ): Promise<{ records: RecordResponse[]; complete: boolean }> {
    const records: RecordResponse[] = [];
    let cursor: string | undefined;
    const maxPages = Math.ceil(limit / 100) + 1;
    for (let page = 0; page < maxPages; page++) {
      const answer = await xrpcGet<{ records: RecordResponse[]; cursor?: string }>(
        pds,
        "com.atproto.repo.listRecords",
        { repo: did, collection, limit: 100, cursor },
        { fetch: this.deps.fetch, timeoutMs: 30_000 },
      );
      records.push(...answer.records);
      if (!answer.cursor || answer.records.length === 0) return { records, complete: true };
      cursor = answer.cursor;
    }
    return { records, complete: false };
  }

  private parse(did: string, { collection, rkey }: Entry, value: unknown): Parsed {
    const { store } = this.deps;
    // A PDS caps records well under this; one that doesn't isn't worth storing.
    if (JSON.stringify(value).length > RECORD_BYTES) return { ok: false, why: "too large" };
    const check = <T>(
      result: ValidationResult<T>,
      save: (record: T, cid: string) => Promise<boolean>,
    ): Parsed =>
      result.ok
        ? { ok: true, save: (cid) => save(result.value, cid) }
        : { ok: false, why: result.errors.join("; ") };
    let parsed: Parsed;
    switch (collection) {
      case NSID.dataset:
        parsed = check(validateDataset(value, rkey), (r, cid) => store.saveDataset(did, cid, r));
        break;
      case NSID.version:
        parsed = check(validateVersion(value, rkey), (r, cid) => store.saveVersion(did, cid, r));
        break;
      case NSID.instance:
        parsed = check(validateInstance(value, rkey), (r, cid) =>
          store.saveInstance(did, instanceRkey(r.url), cid, r),
        );
        break;
      default:
        parsed = { ok: false, why: "not an igloo record" };
    }
    if (!parsed.ok) console.warn(`Invalid ${collection} ${did}/${rkey}: ${parsed.why}`);
    return parsed;
  }

  private async remove(did: string, { collection, rkey }: Entry): Promise<void> {
    const { store } = this.deps;
    if (collection === NSID.dataset) await store.deleteDataset(did, rkey);
    else if (collection === NSID.instance) await store.deleteInstance(did, rkey);
    else {
      const version = parseVersionRkey(rkey);
      if (version) await store.deleteVersion(did, version.dataset, version.version);
    }
  }

  private async isIndexed(did: string, { collection, rkey }: Entry): Promise<boolean> {
    const indexed = await this.deps.store.indexed(did);
    const keys =
      collection === NSID.dataset
        ? indexed.datasets
        : collection === NSID.version
          ? indexed.versions
          : indexed.instances;
    return keys.has(rkey);
  }

  /**
   * A dataset and its latest version arrive as two hints, in either order, and
   * one may get lost. Whichever is here asks for the other if it is missing.
   */
  private async askForMissing(did: string, { collection }: Entry, value: unknown): Promise<void> {
    const { store, jobs } = this.deps;
    if (collection === NSID.dataset) {
      const record = validateDataset(value);
      const latest = record.ok ? record.value.latest : undefined;
      if (record.ok && latest && !(await store.hasVersion(did, record.value.name, latest.version)))
        await jobs.hint([
          formatAtUri({
            did,
            collection: NSID.version,
            rkey: versionRkey(record.value.name, latest.version),
          }),
        ]);
    } else if (collection === NSID.version) {
      const record = validateVersion(value);
      if (record.ok && !(await store.hasDataset(did, record.value.dataset))) {
        await jobs.hint([
          formatAtUri({ did, collection: NSID.dataset, rkey: record.value.dataset }),
        ]);
      }
    }
  }
}

/**
 * The name and avatar in a Bluesky profile record. The avatar is a blob in the
 * owner's own repo, shown through Bluesky's image CDN, which serves only blobs
 * that belong to that account. The address is built here from the DID and the
 * blob's hash, so no record can make a page load an image from anywhere else.
 */
export function readProfile(
  did: string,
  value: unknown,
): { displayName: string | null; avatar: string | null } {
  const profile = (typeof value === "object" && value ? value : {}) as Record<string, any>;
  const name = typeof profile.displayName === "string" ? profile.displayName.trim() : "";
  const cid = profile.avatar?.ref?.$link;
  return {
    displayName: [...name].slice(0, 100).join("") || null,
    avatar:
      typeof cid === "string" && /^[a-z0-9]{20,100}$/.test(cid)
        ? `https://cdn.bsky.app/img/avatar/plain/${did}/${cid}@jpeg`
        : null,
  };
}
