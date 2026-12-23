/**
 * What an owner does with their own private datasets. Every call goes to the
 * owner's own PDS, signed in as the owner.
 */
import { SPACE_TYPE } from "./nsid.ts";
import { spaceOwner, spaceUri } from "./uri.ts";
import { errorName, type PdsCall, SpacesError } from "./xrpc.ts";

const MEMBER_LIST_POLICY = "com.atproto.memberspace.policy";

/** putMembers and removeMembers take at most this many people per call. */
const MEMBERS_PER_CALL = 100;

/**
 * Create the Space for a private dataset: readable only by the people on its
 * member list, and by its owner. Returns the Space's address.
 *
 * If the Space already exists it is kept as it is, members included, but only
 * after checking that its rules are as strict as the ones this would create.
 * Otherwise this throws `SpacePolicyMismatch`. A deleted Space can be created
 * again, and starts empty.
 */
export async function createDatasetSpace(
  call: PdsCall,
  ownerDid: string,
  slug: string,
): Promise<string> {
  const space = spaceUri(ownerDid, slug);
  try {
    const created = (await call("com.atproto.space.createSpace", {
      body: { spaceType: SPACE_TYPE, skey: slug, policy: { $type: MEMBER_LIST_POLICY } },
    })) as { space: string };
    if (created.space !== space) {
      throw new SpacesError(0, "InvalidResponse", `Asked for ${space}, got ${created.space}`);
    }
  } catch (error) {
    if (errorName(error) !== "SpaceAlreadyExists") throw error;
    await checkPolicy(call, space);
  }
  return space;
}

async function checkPolicy(call: PdsCall, space: string) {
  const { policy } = (await call("com.atproto.space.getSpace", { query: { space } })) as {
    policy: Record<string, unknown>;
  };
  const strict =
    policy.$type === MEMBER_LIST_POLICY &&
    !policy.publicRead &&
    !policy.publicWrite &&
    !policy.publishMembers &&
    // An app list would make the PDS refuse the gate's checks.
    !policy.allowedApps;
  if (!strict) {
    throw new SpacesError(
      0,
      "SpacePolicyMismatch",
      `${space} already exists with different access rules, so it can't be used for a private dataset`,
    );
  }
}

/** Delete a dataset's Space with its records and member list. Fine if there is none. */
export async function deleteDatasetSpace(call: PdsCall, space: string): Promise<void> {
  try {
    await call("com.atproto.space.deleteSpace", { body: { space } });
  } catch (error) {
    if (errorName(error) !== "SpaceNotFound") throw error;
  }
}

/**
 * The Spaces of all the owner's private datasets, for rebuilding an instance
 * that lost its database. Deleted ones aren't listed.
 */
export async function listDatasetSpaces(
  call: PdsCall,
  ownerDid: string,
): Promise<{ space: string; slug: string }[]> {
  const prefix = spaceUri(ownerDid, "x").slice(0, -1);
  const spaces = await everyPage(async (cursor) => {
    const page = (await call("com.atproto.space.listSpaces", {
      query: { spaceDid: ownerDid, spaceType: SPACE_TYPE, limit: "100", ...cursor },
    })) as { spaces: { space: string }[]; cursor?: string };
    return { items: page.spaces, cursor: page.cursor };
  });
  return spaces.flatMap(({ space }) =>
    space.startsWith(prefix) ? [{ space, slug: space.slice(prefix.length) }] : [],
  );
}

export type SpaceRecord = {
  collection: string;
  rkey: string;
  cid: string;
  value: Record<string, unknown>;
};

/** Create or replace one of the owner's records in a Space. */
export async function putSpaceRecord(
  call: PdsCall,
  space: string,
  collection: string,
  rkey: string,
  record: Record<string, unknown>,
): Promise<{ uri: string; cid: string }> {
  const { uri, cid } = (await call("com.atproto.space.putRecord", {
    body: {
      space,
      repo: spaceOwner(space),
      collection,
      rkey,
      record: { ...record, $type: collection },
    },
  })) as { uri: string; cid: string };
  return { uri, cid };
}

/** One of the owner's records, or null when the record or the Space doesn't exist. */
export async function getSpaceRecord(
  call: PdsCall,
  space: string,
  collection: string,
  rkey: string,
): Promise<SpaceRecord | null> {
  try {
    const { cid, value } = (await call("com.atproto.space.getRecord", {
      query: { space, repo: spaceOwner(space), collection, rkey },
    })) as Pick<SpaceRecord, "cid" | "value">;
    return { collection, rkey, cid, value };
  } catch (error) {
    if (errorName(error) === "RecordNotFound") return null;
    throw error;
  }
}

/** Delete one of the owner's records. Fine if there is none. */
export async function deleteSpaceRecord(
  call: PdsCall,
  space: string,
  collection: string,
  rkey: string,
): Promise<void> {
  await call("com.atproto.space.deleteRecord", {
    body: { space, repo: spaceOwner(space), collection, rkey },
  });
}

/** All of the owner's records in a Space, optionally of one collection. */
export async function listSpaceRecords(
  call: PdsCall,
  space: string,
  collection?: string,
): Promise<SpaceRecord[]> {
  return everyPage(async (cursor) => {
    const page = (await call("com.atproto.space.listRecords", {
      query: {
        space,
        repo: spaceOwner(space),
        limit: "100",
        ...(collection ? { collection } : {}),
        ...cursor,
      },
    })) as { records: SpaceRecord[]; cursor?: string };
    return { items: page.records, cursor: page.cursor };
  });
}

export type SpaceMember = { did: string; read: boolean; write: boolean };

/** Everyone on a Space's member list. The owner always has access and isn't listed. */
export async function listMembers(call: PdsCall, space: string): Promise<SpaceMember[]> {
  return everyPage(async (cursor) => {
    const page = (await call("com.atproto.memberspace.listMembers", {
      query: { space, limit: "1000", ...cursor },
    })) as { members: SpaceMember[]; cursor?: string };
    return { items: page.members, cursor: page.cursor };
  });
}

/** Let people read a private dataset. Adding someone twice changes nothing. */
export async function addMembers(call: PdsCall, space: string, dids: string[]): Promise<void> {
  for (const batch of batches(dids)) {
    await call("com.atproto.memberspace.putMembers", {
      body: { space, members: batch.map((did) => ({ did, read: true, write: false })) },
    });
  }
}

/**
 * Stop people reading a private dataset. New permission stops at once. A
 * credential someone already holds reads the Space's records until it expires,
 * up to 10 minutes later. DIDs that aren't members are ignored.
 */
export async function removeMembers(call: PdsCall, space: string, dids: string[]): Promise<void> {
  for (const batch of batches(dids)) {
    await call("com.atproto.memberspace.removeMembers", { body: { space, dids: batch } });
  }
}

function batches(dids: string[]): string[][] {
  const unique = [...new Set(dids)];
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += MEMBERS_PER_CALL) {
    out.push(unique.slice(i, i + MEMBERS_PER_CALL));
  }
  return out;
}

/** A server that never stops answering must not fill this one's memory. */
const MAX_ITEMS = 200_000;

async function everyPage<T>(
  load: (cursor: { cursor?: string }) => Promise<{ items: T[]; cursor?: string }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await load(cursor ? { cursor } : {});
    all.push(...page.items);
    if (page.items.length === 0 || !page.cursor || page.cursor === cursor) return all;
    if (all.length > MAX_ITEMS) {
      throw new SpacesError(0, "InvalidResponse", "The account's server lists too many items");
    }
    cursor = page.cursor;
  }
}
