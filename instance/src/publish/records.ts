/**
 * The owner's records, in their own repo for public datasets or in a dataset's
 * Space for private ones. Same shapes and keys either way, so everything above
 * this file is written once.
 */
import { formatAtUri, NSID, spaceUri } from "@igloo/lexicon";
import type { OAuthClient } from "@igloo/platform";
import {
  deleteSpaceRecord,
  errorName,
  getSpaceRecord,
  listSpaceRecords,
  pdsCall,
  putSpaceRecord,
  type PdsCall,
} from "@igloo/spaces";
import { ApiError } from "../errors.ts";
import { describe } from "../util.ts";

/** A server that never stops answering must not fill this one's memory. */
const MAX_RECORDS = 200_000;

type Value = Record<string, unknown>;

export interface RecordStore {
  uri(collection: string, rkey: string): string;
  get(collection: string, rkey: string): Promise<Value | null>;
  put(collection: string, rkey: string, record: object): Promise<string>;
  delete(collection: string, rkey: string): Promise<void>;
  list(collection: string): Promise<{ rkey: string; value: Value }[]>;
}

/** Call the owner's PDS as the owner, with the session kept from their sign-in. */
export async function ownerCall(oauth: Promise<OAuthClient>, did: string): Promise<PdsCall> {
  try {
    const session = await (await oauth).restore(did);
    return pdsCall((path, init) => session.fetchHandler(path, init));
  } catch (error) {
    console.warn(`Couldn't use the stored sign-in of ${did}: ${describe(error)}`);
    throw new ApiError(
      409,
      "SignedOut",
      "The instance's permission to write to the owner's account has ended. Sign in to the console again.",
    );
  }
}

export function publicRecords(call: PdsCall, did: string): RecordStore {
  const uri = (collection: string, rkey: string) => formatAtUri({ did, collection, rkey });
  return {
    uri,
    async get(collection, rkey) {
      try {
        const { value } = (await call("com.atproto.repo.getRecord", {
          query: { repo: did, collection, rkey },
        })) as { value: Value };
        return value;
      } catch (error) {
        if (errorName(error) === "RecordNotFound") return null;
        throw error;
      }
    },
    async put(collection, rkey, record) {
      await call("com.atproto.repo.putRecord", { body: { repo: did, collection, rkey, record } });
      return uri(collection, rkey);
    },
    async delete(collection, rkey) {
      await call("com.atproto.repo.deleteRecord", { body: { repo: did, collection, rkey } });
    },
    async list(collection) {
      const all: { rkey: string; value: Value }[] = [];
      let cursor: string | undefined;
      let before: string | undefined;
      do {
        if (all.length > MAX_RECORDS)
          throw new Error("The account's server lists too many records");
        before = cursor;
        const page = (await call("com.atproto.repo.listRecords", {
          query: { repo: did, collection, limit: "100", ...(cursor && { cursor }) },
        })) as { records: { uri: string; value: Value }[]; cursor?: string };
        all.push(...page.records.map((r) => ({ rkey: r.uri.split("/").at(-1)!, value: r.value })));
        cursor = page.records.length > 0 ? page.cursor : undefined;
      } while (cursor && cursor !== before);
      return all;
    },
  };
}

export function spaceRecords(call: PdsCall, did: string, space: string): RecordStore {
  const uri = (collection: string, rkey: string) => `${space}/${did}/${collection}/${rkey}`;
  const missing = (error: unknown) =>
    ["SpaceNotFound", "SpaceDeleted"].includes(errorName(error) ?? "");
  return {
    uri,
    async get(collection, rkey) {
      try {
        return (await getSpaceRecord(call, space, collection, rkey))?.value ?? null;
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async put(collection, rkey, record) {
      return (await putSpaceRecord(call, space, collection, rkey, record as Value)).uri;
    },
    async delete(collection, rkey) {
      try {
        await deleteSpaceRecord(call, space, collection, rkey);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
    async list(collection) {
      try {
        return await listSpaceRecords(call, space, collection);
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    },
  };
}

/** The records of one dataset. */
export function recordsFor(
  call: PdsCall,
  did: string,
  dataset: { slug: string; private: boolean; space?: string | null },
): RecordStore {
  return dataset.private
    ? spaceRecords(call, did, dataset.space ?? spaceUri(did, dataset.slug))
    : publicRecords(call, did);
}

/**
 * Tell the main site that a public record changed. Only a hint, and it would
 * hear anyway, so a failure is logged and forgotten.
 */
export async function notifyMainSite(mainSite: string | undefined, uri: string): Promise<void> {
  if (!mainSite) return;
  try {
    const res = await fetch(new URL(`/xrpc/${NSID.notifyRecord}`, mainSite), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uri }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    if (!res.ok) console.warn(`${mainSite} answered ${res.status} when told about ${uri}`);
  } catch (error) {
    console.warn(`Couldn't tell ${mainSite} about ${uri}: ${describe(error)}`);
  }
}
