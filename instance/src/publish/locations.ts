import {
  MAX_LOCATIONS,
  type DatasetMeta,
  type DatasetRecord,
  type LatestVersion,
  type Location,
  NSID,
  validateDataset,
} from "@igloo/lexicon";
import type { DatasetRow } from "../db/datasets.ts";
import type { Instance } from "../instance.ts";
import { connectionFor } from "../storage.ts";

/** Where this instance offers a dataset, best first. Private files are only behind the gate. */
export function locationsFor(inst: Instance, owner: string, isPrivate: boolean): Location[] {
  const { publicUrl } = connectionFor(inst.settings, owner);
  return [
    ...(publicUrl && !isPrivate ? [{ type: "https" as const, url: publicUrl }] : []),
    { type: "gate", url: inst.settings.publicUrl },
  ];
}

export const sameLocation = (a: { type: string; url?: unknown }, b: typeof a) =>
  a.type === b.type && a.url === b.url;

/** The locations in a record that this instance didn't write, such as a mirror. */
export function othersIn(
  inst: Instance,
  row: Pick<DatasetRow, "owner" | "locations">,
  isPrivate: boolean,
  current: DatasetRecord | null | undefined,
): Location[] {
  const written = [
    ...(JSON.parse(row.locations) as Location[]),
    ...locationsFor(inst, row.owner, isPrivate),
  ];
  return (current?.locations ?? []).filter((l) => !written.some((w) => sameLocation(w, l)));
}

/**
 * The dataset record to write. Fields and locations in the current record that
 * this instance didn't write, such as a mirror, are kept.
 */
export function datasetRecordFor(
  inst: Instance,
  row: Pick<DatasetRow, "owner" | "slug" | "locations">,
  {
    isPrivate,
    meta,
    latest,
    current,
    others = othersIn(inst, row, isPrivate, current),
  }: {
    isPrivate: boolean;
    meta: DatasetMeta;
    latest: LatestVersion;
    current?: DatasetRecord | null;
    /** The locations besides this instance's own. */
    others?: Location[];
  },
): { record: DatasetRecord; locations: Location[] } {
  const now = new Date().toISOString();
  const locations = locationsFor(inst, row.owner, isPrivate);
  const {
    title: _t,
    description: _d,
    license: _l,
    tags: _g,
    readme: _r,
    createdAt = now,
    ...kept
  } = current ?? {};
  const record: DatasetRecord = {
    ...kept,
    $type: NSID.dataset,
    name: row.slug,
    ...meta,
    locations: [...locations, ...others].slice(0, MAX_LOCATIONS),
    latest,
    createdAt,
    ...(current && { updatedAt: now }),
  };
  const result = validateDataset(record, row.slug);
  if (!result.ok) throw new Error(`Made an invalid dataset record: ${result.errors.join("; ")}`);
  return { record, locations };
}
