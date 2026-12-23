/**
 * Who may read a private dataset. The Space's member list on the owner's PDS is
 * the truth, and the gate asks it every time; the table here only remembers
 * handles, so that someone can be removed after their handle stops working.
 */
import { isDid, parseAuthority } from "@igloo/lexicon";
import type { UpdateMembersResponse } from "@igloo/lexicon/api";
import { addMembers, listMembers, removeMembers } from "@igloo/spaces";
import { getDataset } from "../db/datasets.ts";
import { ApiError, notFound } from "../errors.ts";
import type { Instance } from "../instance.ts";
import type { Member } from "../shared/types.ts";
import { mapLimit } from "../util.ts";
import { ownerCall } from "./records.ts";

/** What someone just removed can still do, and for how long. */
export const limitsOf = (inst: Instance): UpdateMembersResponse["limits"] => ({
  linkSeconds: inst.settings.linkSeconds,
  recordSeconds: 600,
});

async function open(inst: Instance, owner: string, slug: string) {
  const row = await getDataset(inst.db, owner, slug);
  if (!row) throw notFound(`dataset called ${slug}`);
  if (!row.private) {
    throw new ApiError(409, "NotPrivate", `${slug} is public: anyone can read it`);
  }
  if (!row.space) {
    throw new ApiError(409, "NotPublished", `Publish ${slug} first, then choose who can read it`);
  }
  return { space: row.space, call: await ownerCall(inst.oauth(), owner) };
}

export async function getMembers(inst: Instance, owner: string, slug: string): Promise<Member[]> {
  const { space, call } = await open(inst, owner, slug);
  const [members, handles] = await Promise.all([
    listMembers(call, space),
    remembered(inst, owner, slug),
  ]);
  const found = await mapLimit(
    members.filter((m) => m.read),
    8,
    async ({ did }) => {
      const handle = handles.get(did) ?? (await inst.identity.handleOf(did));
      return { did, ...(handle && { handle }) };
    },
  );
  await remember(inst, owner, slug, found);
  return found;
}

export async function updateMembers(
  inst: Instance,
  owner: string,
  slug: string,
  { add = [], remove = [] }: { add?: string[]; remove?: string[] },
): Promise<UpdateMembersResponse> {
  const { space, call } = await open(inst, owner, slug);
  const handles = await remembered(inst, owner, slug);
  const known = new Map([...handles].map(([did, handle]) => [handle, did]));
  // Find everyone before changing anything, so a typo changes nothing.
  const [adding, removing] = await Promise.all([
    mapLimit(add, 8, (person) => inst.identity.find(person)),
    mapLimit(remove, 8, async (person) => {
      const authority = parseAuthority(person) ?? person;
      if (isDid(authority)) return authority;
      return known.get(authority) ?? (await inst.identity.find(authority)).did;
    }),
  ]);
  const removed = new Set(removing);
  const joining = adding.filter(({ did }) => did !== owner && !removed.has(did));
  if (removing.length > 0) await removeMembers(call, space, removing);
  if (joining.length > 0)
    await addMembers(
      call,
      space,
      joining.map((m) => m.did),
    );
  await inst.db.batch(
    removing.map((did) =>
      inst.db
        .prepare("DELETE FROM members WHERE owner = ? AND slug = ? AND did = ?")
        .bind(owner, slug, did),
    ),
  );
  await remember(inst, owner, slug, joining);
  return { members: await getMembers(inst, owner, slug), limits: limitsOf(inst) };
}

async function remembered(inst: Instance, owner: string, slug: string) {
  const { results } = await inst.db
    .prepare("SELECT did, handle FROM members WHERE owner = ? AND slug = ? AND handle IS NOT NULL")
    .bind(owner, slug)
    .all<{ did: string; handle: string }>();
  return new Map(results.map((r) => [r.did, r.handle]));
}

async function remember(inst: Instance, owner: string, slug: string, members: Member[]) {
  await inst.db.batch(
    members.map(({ did, handle }) =>
      inst.db
        .prepare(
          `INSERT INTO members (owner, slug, did, handle) VALUES (?, ?, ?, ?)
           ON CONFLICT (owner, slug, did) DO UPDATE SET handle = coalesce(excluded.handle, handle)`,
        )
        .bind(owner, slug, did, handle ?? null),
    ),
  );
}
