/**
 * Losing the database loses nothing that was published. This reads the owner's
 * records from their PDS, checks the manifests they point to in the bucket, and
 * fills the tables again. Drafts, tokens and the gate log are gone.
 */
import { NSID } from "@igloo/lexicon";
import { listDatasetSpaces } from "@igloo/spaces";
import { listDatasets } from "../db/datasets.ts";
import type { Instance } from "../instance.ts";
import type { RebuildResult } from "../shared/types.ts";
import { describe } from "../util.ts";
import { lockOf } from "./publish.ts";
import { ownerCall, publicRecords } from "./records.ts";
import { syncDataset } from "./sync.ts";

/** One at a time per owner: asking again while it runs waits for the same one. */
export function rebuild(inst: Instance, owner: string): Promise<RebuildResult> {
  const running = inst.rebuilds.get(owner);
  if (running && !running.result.finishedAt) return running.done;
  const result: RebuildResult = {
    startedAt: new Date().toISOString(),
    datasets: [],
    skipped: [],
  };
  const done = run(inst, owner, result)
    .catch((error) => {
      console.error(`Rebuilding ${owner} failed: ${describe(error)}`);
      result.error = error instanceof Error ? error.message : "It failed";
    })
    .then(() => {
      result.finishedAt = new Date().toISOString();
      return result;
    });
  inst.rebuilds.set(owner, { result, done });
  return done;
}

async function run(inst: Instance, owner: string, result: RebuildResult): Promise<void> {
  const call = await ownerCall(inst.oauth(), owner);
  const records = publicRecords(call, owner);
  const [datasets, versions, rows] = await Promise.all([
    records.list(NSID.dataset),
    records.list(NSID.version),
    listDatasets(inst.db, owner),
  ]);

  const sync = async (
    target: { slug: string; private: boolean; space?: string | null },
    versionRecords?: typeof versions,
  ) => {
    const synced = await inst.locks
      .run(lockOf(owner, target.slug), () => syncDataset(inst, call, owner, target, versionRecords))
      .catch((error) => ({
        versions: 0,
        skipped: [{ name: target.slug, reason: `It couldn't be read: ${describe(error)}` }],
      }));
    result.skipped.push(...synced.skipped);
    if (synced.versions > 0) {
      result.datasets.push({
        slug: target.slug,
        private: target.private,
        versions: synced.versions,
      });
    }
  };

  // Published here once, but perhaps no longer in the owner's records.
  const known = rows.filter((row) => row.state === "published");
  const slugs = new Set([
    ...datasets.map(({ rkey }) => rkey),
    ...known.flatMap((row) => (row.private ? [] : [row.slug])),
  ]);
  for (const slug of slugs) await sync({ slug, private: false }, versions);

  let spaces: { slug: string; space: string }[] = [];
  try {
    spaces = await listDatasetSpaces(call, owner);
  } catch (error) {
    result.skipped.push({
      name: "private datasets",
      reason: `Your account's server couldn't list your Spaces: ${describe(error)}`,
    });
  }
  const listed = new Set(spaces.map(({ slug }) => slug));
  for (const row of known) {
    if (row.private && row.space && !listed.has(row.slug))
      spaces.push({ slug: row.slug, space: row.space });
  }
  for (const { slug, space } of spaces) await sync({ slug, private: true, space });
}
