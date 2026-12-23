/**
 * Bringing what the database says about a dataset in line with the owner's
 * records and bucket, which are the truth. Used before publishing when the two
 * disagree, and for every dataset when an instance rebuilds itself.
 */
import {
  NSID,
  parseVersionRkey,
  validateDataset,
  validateVersion,
  type DatasetRecord,
  type VersionRecord,
} from "@igloo/lexicon";
import type { PdsCall } from "@igloo/spaces";
import { NotFoundError } from "@igloo/storage";
import {
  getDataset,
  insertDataset,
  listVersions,
  manifestRefOf,
  saveVersion,
  setMeta,
  setPublished,
  setUnpublished,
} from "../db/datasets.ts";
import { readManifest } from "../gate/manifests.ts";
import type { Instance } from "../instance.ts";
import { mapLimit } from "../util.ts";
import { locationsFor, sameLocation } from "./locations.ts";
import { recordsFor, type RecordStore } from "./records.ts";

export type SyncResult = {
  /** Versions now in the database. None when the dataset isn't published or isn't ours to serve. */
  versions: number;
  skipped: { name: string; reason: string }[];
};

type Target = { slug: string; private: boolean; space?: string | null };
type Listed = Awaited<ReturnType<RecordStore["list"]>>;

/** Call this holding the dataset's lock. `versionRecords` saves listing them again. */
export async function syncDataset(
  inst: Instance,
  call: PdsCall,
  owner: string,
  target: Target,
  versionRecords?: Listed,
): Promise<SyncResult> {
  const { db } = inst;
  const { slug } = target;
  const skip = (name: string, reason: string): SyncResult => ({
    versions: 0,
    skipped: [{ name, reason }],
  });
  const row = await getDataset(db, owner, slug);
  const records = recordsFor(call, owner, target);
  const value = await records.get(NSID.dataset, slug);
  const otherWay = row?.state === "published" && (row.private !== 0) !== target.private;
  if (!value) {
    if (row?.state === "published" && !otherWay) await db.batch(setUnpublished(db, owner, slug));
    return { versions: 0, skipped: [] };
  }
  if (otherWay) {
    return skip(slug, "It is published both publicly and privately; the first one found was kept");
  }
  const dataset = validateDataset(value, slug);
  if (!dataset.ok) return skip(slug, `Its dataset record is not valid: ${dataset.errors[0]}`);
  const { latest } = dataset.value;
  if (!latest) return { versions: 0, skipped: [] };

  const reader = await inst.storage.readers.forOwner(owner);
  if (!reader) return skip(slug, "This account has no storage here");
  const listed = (versionRecords ?? (await records.list(NSID.version))).filter(
    ({ rkey }) => parseVersionRkey(rkey)?.dataset === slug,
  );
  const checked = await mapLimit(listed, 8, async ({ rkey, value }) => {
    const version = validateVersion(value, rkey);
    if (!version.ok) return { rkey, reason: `Its record is not valid: ${version.errors[0]}` };
    const manifest = await readManifest(reader, version.value.manifest).catch((error) => {
      if (error instanceof NotFoundError) return "missing" as const;
      throw error;
    });
    if (manifest === "missing") {
      return { rkey, reason: "Its manifest is not in this instance's bucket" };
    }
    const named = manifest?.value;
    const matches =
      named?.owner === owner && named.dataset === slug && named.version === version.value.version;
    if (!matches) return { rkey, reason: "Its manifest doesn't match its record" };
    return { rkey, record: value, version: version.value };
  });
  const skipped = checked.flatMap((c) => (c.reason ? [{ name: c.rkey, reason: c.reason }] : []));
  const good = checked.flatMap((c) => (c.version ? [c as Required<typeof c>] : []));
  if (!good.some(({ version }) => version.manifest.sha256 === latest.manifest.sha256)) {
    // Probably published from another instance. Its records are not ours to serve or change.
    return {
      versions: 0,
      skipped: [
        ...skipped,
        { name: slug, reason: "Its latest version is not in this instance's bucket" },
      ],
    };
  }

  const ours = locationsFor(inst, owner, target.private);
  await db.batch([
    ...(row ? [] : [insertDataset(db, owner, slug, { isPrivate: target.private })]),
    setMeta(db, owner, slug, dataset.value),
    db
      .prepare("UPDATE datasets SET created_at = ? WHERE owner = ? AND slug = ?")
      .bind(dataset.value.createdAt, owner, slug),
    setPublished(db, owner, slug, {
      isPrivate: target.private,
      space: target.space ?? undefined,
      record: value,
      locations: (value as DatasetRecord).locations.filter((l) =>
        ours.some((o) => sameLocation(o, l)),
      ),
    }),
    db.prepare("UPDATE versions SET published = 0 WHERE owner = ? AND slug = ?").bind(owner, slug),
    ...good.map(({ rkey, record }) =>
      saveVersion(db, owner, slug, {
        record: record as VersionRecord,
        uri: records.uri(NSID.version, rkey),
      }),
    ),
  ]);
  return { versions: good.length, skipped };
}

/** The published version the database knows, to compare with the PDS. */
export async function localLatest(inst: Instance, owner: string, slug: string) {
  const row = await getDataset(inst.db, owner, slug);
  if (row?.state !== "published") return undefined;
  const [latest] = await listVersions(inst.db, owner, slug);
  return latest && { manifest: manifestRefOf(latest) };
}
