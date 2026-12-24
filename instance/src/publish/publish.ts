/**
 * Publishing, in one place: the tool API and the console both end up here.
 * The order is files, manifest, `version` record, `dataset` record, so anyone
 * who sees a new `latest` can fetch it.
 */
import {
  blobKey,
  formatName,
  manifestKey,
  MAX_LOCATIONS,
  NSID,
  outboardKey,
  pinnedName,
  summarizeVersion,
  usableOutboard,
  versionRkey,
  type DatasetMeta,
  type DatasetRecord,
  type Location,
  type Manifest,
  type ManifestRef,
  type VersionRecord,
} from "@igloo/lexicon";
import type { ToolDataset } from "@igloo/lexicon/api";
import { isLoopback } from "@igloo/platform";
import { createDatasetSpace, supportsSpaces, type PdsCall } from "@igloo/spaces";
import { NotFoundError, type ObjectReader } from "@igloo/storage";
import {
  getDataset,
  insertDataset,
  lastVersion,
  rowMeta,
  saveVersion,
  setMeta,
  setPublished,
  setUnpublished,
  type DatasetRow,
} from "../db/datasets.ts";
import { ApiError, invalid, notFound } from "../errors.ts";
import { readManifest } from "../gate/manifests.ts";
import type { Instance } from "../instance.ts";
import { isLimited, requireTerms, requireUploads } from "../limits.ts";
import type { Published } from "../shared/types.ts";
import { connectionFor } from "../storage.ts";
import { mapLimit, some } from "../util.ts";
import { datasetRecordFor, locationsFor, othersIn, sameLocation } from "./locations.ts";
import { notifyMainSite, ownerCall, recordsFor } from "./records.ts";
import { ensureInstanceRecord } from "./instance-record.ts";
import { localLatest, syncDataset } from "./sync.ts";

export type PublishInput = {
  dataset: string;
  private: boolean;
  manifest: ManifestRef;
  meta?: DatasetMeta;
  note?: string;
};

/** In a tool's request an empty field clears what was there. */
export const withoutEmpty = (meta: DatasetMeta): DatasetMeta =>
  Object.fromEntries(Object.entries(meta).filter(([, value]) => value.length > 0));

export const lockOf = (owner: string, slug: string) => `${owner}/${slug}`;

export function publishVersion(
  inst: Instance,
  owner: string,
  input: PublishInput,
): Promise<Published> {
  requireUploads(inst, owner);
  return inst.locks.run(lockOf(owner, input.dataset), () => publish(inst, owner, input));
}

async function publish(inst: Instance, owner: string, input: PublishInput): Promise<Published> {
  const { db } = inst;
  const { dataset: slug, private: isPrivate } = input;
  if (isPrivate) refusePublicBucket(inst, owner);

  const reader = await inst.storage.readers.forOwner(owner);
  if (!reader) throw new ApiError(409, "NoStorage", "This account has no storage here");
  checkManifestSize(inst, input.manifest);
  const manifest = await loadManifest(reader, input.manifest);
  if (manifest.owner !== owner || manifest.dataset !== slug) {
    throw new ApiError(
      400,
      "InvalidManifest",
      `The manifest is for ${manifest.owner}/${manifest.dataset}, not ${owner}/${slug}`,
    );
  }

  let row = await getDataset(db, owner, slug);
  refuseOtherVisibility(row, isPrivate);
  const call = await ownerCall(inst.oauth(), owner);
  const target = { slug, private: isPrivate, space: row?.space };
  const current = (await recordsFor(call, owner, target).get(
    NSID.dataset,
    slug,
  )) as DatasetRecord | null;

  // The PDS may know of versions this database doesn't: an older copy was
  // restored, or the last publish stopped halfway. Catch up before adding one.
  const published = current?.latest?.manifest.sha256;
  if (published !== (await localLatest(inst, owner, slug))?.manifest.sha256) {
    await syncDataset(inst, call, owner, target);
    row = await getDataset(db, owner, slug);
    refuseOtherVisibility(row, isPrivate);
    if (published !== (await localLatest(inst, owner, slug))?.manifest.sha256) {
      throw new ApiError(
        409,
        "PublishedElsewhere",
        `${slug} is already published, and its files are not in this instance's bucket`,
      );
    }
  }

  const meta = withoutEmpty({ ...(row && rowMeta(row)), ...input.meta });
  const terms = await requireTerms(inst, owner, meta.license);

  // Asking twice is fine: a tool that lost the first answer gets it again.
  if (published !== input.manifest.sha256) {
    const expected = ((await lastVersion(db, owner, slug))?.number ?? 0) + 1;
    if (manifest.version !== expected) {
      throw new ApiError(
        409,
        "VersionConflict",
        `The next version of ${slug} is ${expected}, but the manifest says ${manifest.version}`,
        { expected },
      );
    }
    await checkFiles(inst, reader, manifest);

    let space: string | undefined;
    if (isPrivate) space = row?.space ?? (await openSpace(inst, call, owner, slug));
    const records = recordsFor(call, owner, { slug, private: isPrivate, space });

    if (!row) {
      await insertDataset(db, owner, slug, { isPrivate, meta }).run();
      row = (await getDataset(db, owner, slug))!;
    }
    const version: VersionRecord = {
      $type: NSID.version,
      dataset: slug,
      version: manifest.version,
      manifest: input.manifest,
      ...summarizeVersion(manifest),
      ...(input.note && { note: input.note }),
      // From the manifest, so that trying again writes the same record.
      createdAt: manifest.createdAt,
    };
    const { record, locations } = datasetRecordFor(inst, row, {
      isPrivate,
      meta,
      current,
      latest: {
        version: version.version,
        manifest: version.manifest,
        createdAt: version.createdAt,
      },
    });
    const versionUri = await records.put(NSID.version, versionRkey(slug, version.version), version);
    await records.put(NSID.dataset, slug, record);
    await db.batch([
      setMeta(db, owner, slug, meta),
      saveVersion(db, owner, slug, {
        record: version,
        uri: versionUri,
        license: meta.license,
        terms,
      }),
      setPublished(db, owner, slug, { isPrivate, space, record, locations }),
    ]);
    if (!isPrivate) tellMainSite(inst, records.uri(NSID.dataset, slug));
    // Without it nobody can find this gate from the owner's handle.
    void inst.background.run("Writing the instance record", () =>
      ensureInstanceRecord(inst, call, owner),
    );
    row = (await getDataset(db, owner, slug))!;
  }

  const handle = await inst.identity.handleOf(owner);
  return {
    name: formatName({ authority: handle ?? owner, dataset: slug, ref: { kind: "latest" } }),
    pinned: pinnedName(owner, slug, input.manifest.sha256),
    version: manifest.version,
    uri: recordsFor(call, owner, { slug, private: isPrivate, space: row!.space }).uri(
      NSID.dataset,
      slug,
    ),
  };
}

export function tellMainSite(inst: Instance, uri: string): void {
  void inst.background.run("Notifying the main site", () =>
    notifyMainSite(inst.settings.mainSite, uri),
  );
}

function refuseOtherVisibility(row: DatasetRow | null, isPrivate: boolean): void {
  if (row?.state !== "published" || (row.private !== 0) === isPrivate) return;
  throw new ApiError(
    409,
    "VisibilityFixed",
    `${row.slug} is ${isPrivate ? "public" : "private"}. To change that, unpublish it in the console first.`,
  );
}

/** Private files in a bucket anyone can read wouldn't be private, whatever the gate says. */
export function refusePublicBucket(inst: Instance, owner: string): void {
  if (!connectionFor(inst.settings, owner).publicUrl) return;
  throw new ApiError(
    409,
    "PublicBucket",
    "This instance's bucket is public (IGLOO_S3_PUBLIC_URL), so nothing in it can be private. Use an instance with a private bucket.",
  );
}

/** Reading a manifest takes several times its size in memory, which some hosts have little of. */
export function checkManifestSize(inst: Instance, { size }: ManifestRef): void {
  const { maxManifestBytes } = inst.settings;
  if (size <= maxManifestBytes) return;
  throw new ApiError(
    413,
    "TooManyFiles",
    `This version's file list is ${size} bytes, and this instance can take ${maxManifestBytes}. Use fewer, larger files.`,
  );
}

async function loadManifest(reader: ObjectReader, ref: ManifestRef): Promise<Manifest> {
  const manifest = await readManifest(reader, ref).catch((error) => {
    if (!(error instanceof NotFoundError)) throw error;
    throw new ApiError(
      400,
      "MissingManifest",
      `There is nothing at ${manifestKey(ref.sha256)} in the bucket`,
    );
  });
  if (manifest) return manifest.value;
  throw new ApiError(
    400,
    "InvalidManifest",
    "The manifest in the bucket doesn't match its hash and size, or breaks the format's rules",
  );
}

/** Every object the manifest names must be there, with the size it says. */
async function checkFiles(inst: Instance, reader: ObjectReader, manifest: Manifest) {
  // Igloo's own folder holds every dataset's files, private ones too, under
  // names made from their hashes. A manifest may only point at the file it says.
  const foreign = manifest.files.filter(
    ({ key, sha256 }) =>
      key.startsWith("igloo/v1/") && key !== blobKey(sha256) && !key.startsWith("igloo/v1/files/"),
  );
  if (foreign.length > 0) {
    throw new ApiError(
      400,
      "InvalidManifest",
      `Not where these files belong: ${some(foreign.map((f) => f.path))}`,
    );
  }
  const sizes = new Map<string, number>();
  const wrong: string[] = [];
  for (const file of manifest.files) {
    const outboard = usableOutboard(file);
    if (outboard && outboard.key !== outboardKey(outboard.blake3)) wrong.push(outboard.key);
    for (const { key, size } of outboard ? [file, outboard] : [file]) {
      if ((sizes.get(key) ?? size) !== size) wrong.push(key);
      sizes.set(key, size);
    }
  }
  const missing: string[] = [];
  await mapLimit([...sizes], 32, async ([key, size]) => {
    try {
      if ((await reader.head(key)).size !== size) wrong.push(key);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      missing.push(key);
    }
  });
  if (missing.length > 0) {
    throw new ApiError(400, "MissingFiles", `Not in the bucket: ${some(missing.sort())}`);
  }
  if (wrong.length > 0) {
    throw new ApiError(
      400,
      "WrongSize",
      `Not the size the manifest says: ${some([...new Set(wrong)].sort())}`,
    );
  }
  const { owner } = reader.connection;
  if (isLimited(inst, owner)) {
    const { maxFileBytes, quotaBytes } = inst.settings;
    const all = [...sizes.values()];
    if (all.some((size) => size > maxFileBytes) || all.reduce((a, b) => a + b, 0) > quotaBytes) {
      throw new ApiError(413, "QuotaExceeded", "This version is larger than an account may store");
    }
  }
}

/** The Space for a private dataset's records and member list. */
async function openSpace(inst: Instance, call: PdsCall, owner: string, slug: string) {
  const { pds } = await inst.identity.resolve(owner);
  if (!(await supportsSpaces(pds, { fetch: inst.fetch }))) {
    throw new ApiError(
      409,
      "NoSpaces",
      `Your account's server (${new URL(pds).host}) doesn't have Spaces yet, which private datasets need. Public datasets work.`,
    );
  }
  return createDatasetSpace(call, owner, slug);
}

/** A dataset's description changed. If it is published, so does its record. */
export async function updateMeta(
  inst: Instance,
  owner: string,
  slug: string,
  change: (meta: DatasetMeta) => DatasetMeta,
): Promise<void> {
  await inst.locks.run(lockOf(owner, slug), async () => {
    const row = await getDataset(inst.db, owner, slug);
    if (!row) throw notFound(`dataset called ${slug}`);
    const meta = change(rowMeta(row));
    if (row.state !== "published") {
      await setMeta(inst.db, owner, slug, meta).run();
      return;
    }
    await requireTerms(inst, owner, meta.license);
    await rewriteRecord(inst, row, meta);
  });
}

/**
 * Change where a published dataset's record says its files are, which is how a
 * mirror is announced. This instance's own locations always stay: they follow
 * from its settings.
 */
export async function updateLocations(
  inst: Instance,
  owner: string,
  slug: string,
  { add = [], remove = [] }: { add?: Location[]; remove?: string[] },
): Promise<ToolDataset> {
  requireUploads(inst, owner);
  await inst.locks.run(lockOf(owner, slug), async () => {
    const row = await getDataset(inst.db, owner, slug);
    if (!row) throw notFound(`dataset called ${slug}`);
    if (row.state !== "published") {
      throw new ApiError(409, "NotPublished", `${slug} isn't published`);
    }
    const isPrivate = row.private !== 0;
    const own = locationsFor(inst, owner, isPrivate);
    const kept = own.find(({ url }) => remove.includes(url as string));
    if (kept) {
      throw invalid(`${kept.url} is where this instance serves ${slug}, so it can't be removed`);
    }
    if (isPrivate && add.some(({ type }) => type === "https")) {
      throw new ApiError(
        409,
        "PublicBucket",
        `${slug} is private, and anyone can read files at a plain https location. Add a gate instead.`,
      );
    }
    const here = isLoopback(inst.settings.publicUrl);
    const nowhere = add.find(({ url }) => !here && isLoopback(url as string));
    if (nowhere) throw invalid(`${nowhere.url} only leads somewhere on your own computer`);
    await requireTerms(inst, owner, rowMeta(row).license);
    await rewriteRecord(inst, row, rowMeta(row), (current) => {
      const others = current.filter(({ url }) => !remove.includes(url as string));
      for (const location of add) {
        if (![...own, ...others].some((l) => sameLocation(l, location))) others.push(location);
      }
      if (own.length + others.length > MAX_LOCATIONS) {
        throw invalid(`A dataset can have at most ${MAX_LOCATIONS} locations`);
      }
      return others;
    });
  });
  return publishedDataset(inst, owner, slug);
}

/** A published dataset's record, as it is now. */
export async function publishedDataset(
  inst: Instance,
  owner: string,
  slug: string,
): Promise<ToolDataset> {
  const row = await getDataset(inst.db, owner, slug);
  if (!row) throw notFound(`dataset called ${slug}`);
  if (!row.record) throw new ApiError(409, "NotPublished", `${slug} isn't published`);
  return { dataset: JSON.parse(row.record) as DatasetRecord, private: row.private !== 0 };
}

/** Write a published dataset's record again, with the version it has. */
async function rewriteRecord(
  inst: Instance,
  row: DatasetRow,
  meta: DatasetMeta,
  changeOthers?: (others: Location[]) => Location[],
): Promise<void> {
  const { db } = inst;
  const { owner, slug } = row;
  const isPrivate = row.private !== 0;
  const call = await ownerCall(inst.oauth(), owner);
  const records = recordsFor(call, owner, { slug, private: isPrivate, space: row.space });
  const current = (await records.get(NSID.dataset, slug)) as DatasetRecord | null;
  if (!current?.latest) {
    throw new ApiError(409, "OutOfStep", `${slug}'s record is gone from your account. Rebuild.`);
  }
  const before = othersIn(inst, row, isPrivate, current);
  const others = changeOthers ? changeOthers(before) : before;
  if (changeOthers && JSON.stringify(others) === JSON.stringify(before)) return;
  const { record, locations } = datasetRecordFor(inst, row, {
    isPrivate,
    meta,
    current,
    latest: current.latest,
    others,
  });
  await records.put(NSID.dataset, slug, record);
  await db.batch([
    setMeta(db, owner, slug, meta),
    setPublished(db, owner, slug, { isPrivate, space: row.space ?? undefined, record, locations }),
  ]);
  if (!isPrivate) tellMainSite(inst, records.uri(NSID.dataset, slug));
}

/** Delete the dataset's records. The files, and a private dataset's member list, are kept. */
export async function unpublish(inst: Instance, owner: string, slug: string): Promise<void> {
  const { db } = inst;
  await inst.locks.run(lockOf(owner, slug), async () => {
    const row = await getDataset(db, owner, slug);
    if (!row) throw notFound(`dataset called ${slug}`);
    if (row.state !== "published")
      throw new ApiError(409, "NotPublished", `${slug} isn't published`);
    const isPrivate = row.private !== 0;
    const call = await ownerCall(inst.oauth(), owner);
    const records = recordsFor(call, owner, { slug, private: isPrivate, space: row.space });
    // The dataset record goes first: nothing then points at a version being deleted.
    await records.delete(NSID.dataset, slug);
    const versions = await records.list(NSID.version);
    for (const { rkey, value } of versions) {
      if (value.dataset === slug) await records.delete(NSID.version, rkey);
    }
    await db.batch(setUnpublished(db, owner, slug));
    if (!isPrivate) tellMainSite(inst, records.uri(NSID.dataset, slug));
  });
}
