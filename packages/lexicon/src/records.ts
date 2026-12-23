/**
 * Record schemas: `dataset`, `version` and `instance`.
 *
 * Parsing ignores unknown fields: lexicons grow by adding optional fields, so
 * a record written by a newer igloo must still validate here. Records
 * describe data and point to it; they never carry the data, and never secrets.
 */
import { z } from "zod";
import { NSID } from "./nsid.ts";
import {
  column,
  count,
  datetime,
  httpsRoot,
  instanceUrl,
  sha256Hex,
  slug,
  tag,
  text,
  textBytes,
  validate,
  versionNumber,
  type ValidationResult,
} from "./scalars.ts";
import { instanceRkey, parseAtUri, versionRkey } from "./uri.ts";

export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
export const MAX_FILES = 100_000;
export const MAX_SUMMARY_COLUMNS = 200;

export const httpsLocation = z.object({ type: z.literal("https"), url: httpsRoot });
export const gateLocation = z.object({ type: z.literal("gate"), url: instanceUrl });

/** A hint about where the bytes are: a public root, or an instance's gate. */
export const location = z.discriminatedUnion("type", [httpsLocation, gateLocation]);

/** Names a manifest by its hash. */
export const manifestRef = z.object({
  sha256: sha256Hex,
  /** Bytes. */
  size: count.max(MAX_MANIFEST_BYTES),
});

export const latestVersion = z.object({
  version: versionNumber,
  manifest: manifestRef,
  createdAt: datetime,
});

/** The descriptive fields of a dataset, all optional and all changeable. */
export const datasetMeta = z.object({
  title: text(200).optional(),
  description: text(3000).optional(),
  /** SPDX identifier where one exists, e.g. CC-BY-4.0. */
  license: text(100).optional(),
  tags: z.array(tag).max(20).optional(),
  /** Markdown. */
  readme: textBytes(50_000).optional(),
});

/** `<ns>.dataset`, rkey = `name`. */
export const datasetRecord = z.object({
  $type: z.literal(NSID.dataset),
  name: slug,
  ...datasetMeta.shape,
  /** In order of preference. */
  locations: z.array(location).min(1).max(16),
  /** Absent until the first version exists. */
  latest: latestVersion.optional(),
  createdAt: datetime,
  updatedAt: datetime.optional(),
});

export const versionNote = text(1000);

/** What a version holds, derived from its manifest (see summarizeVersion). */
export const versionSummary = z.object({
  files: z.number().int().positive().max(MAX_FILES),
  bytes: count,
  /** Summed over the files that report rows. */
  rows: count.optional(),
  /** Any short name, not only today's: a newer format must not hide the record. */
  formats: z.array(z.string().min(1).max(32)).max(16).optional(),
  columns: z.array(column).max(MAX_SUMMARY_COLUMNS).optional(),
});

/** `<ns>.version`, rkey = `<dataset>:<version>` (see versionRkey). Never edited once written. */
export const versionRecord = z.object({
  $type: z.literal(NSID.version),
  dataset: slug,
  version: versionNumber,
  manifest: manifestRef,
  ...versionSummary.shape,
  note: versionNote.optional(),
  createdAt: datetime,
});

/** `<ns>.instance`, rkey = the instance's host (see instanceRkey). */
export const instanceRecord = z.object({
  $type: z.literal(NSID.instance),
  url: instanceUrl,
  name: text(100).min(1),
  description: text(1000).optional(),
  createdAt: datetime,
});

const NOTIFIABLE: readonly string[] = [
  NSID.dataset,
  NSID.version,
  NSID.instance,
  // Until the instance and main site are ported off dataDir.
  NSID.dataDir,
];

/** Input to the `<ns>.notifyRecord` XRPC procedure. */
export const notifyRecordInput = z.object({
  uri: z.string().refine((uri) => {
    const parsed = parseAtUri(uri);
    return parsed !== null && NOTIFIABLE.includes(parsed.collection);
  }, "expected the AT URI of an igloo record"),
});

export type Location = z.infer<typeof location>;
export type HttpsLocation = z.infer<typeof httpsLocation>;
export type GateLocation = z.infer<typeof gateLocation>;
export type ManifestRef = z.infer<typeof manifestRef>;
export type LatestVersion = z.infer<typeof latestVersion>;
export type DatasetMeta = z.infer<typeof datasetMeta>;
export type DatasetRecord = z.infer<typeof datasetRecord>;
export type VersionSummary = z.infer<typeof versionSummary>;
export type VersionRecord = z.infer<typeof versionRecord>;
export type InstanceRecord = z.infer<typeof instanceRecord>;
export type NotifyRecordInput = z.infer<typeof notifyRecordInput>;

export function validateLocation(input: unknown): ValidationResult<Location> {
  return validate(location, input, "(location)");
}

/** Validate a record and, when `rkey` is given, that it sits under the right key. */
function validateRecord<T>(
  schema: z.ZodType<T>,
  input: unknown,
  rkey: string | undefined,
  expectedRkey: (record: T) => string,
): ValidationResult<T> {
  const result = validate(schema, input);
  if (!result.ok || rkey === undefined) return result;
  const expected = expectedRkey(result.value);
  if (rkey === expected) return result;
  return { ok: false, errors: [`(rkey): expected ${expected}, got ${rkey}`] };
}

export function validateDataset(input: unknown, rkey?: string): ValidationResult<DatasetRecord> {
  return validateRecord(datasetRecord, input, rkey, (r) => r.name);
}

export function validateVersion(input: unknown, rkey?: string): ValidationResult<VersionRecord> {
  return validateRecord(versionRecord, input, rkey, (r) => versionRkey(r.dataset, r.version));
}

export function validateInstance(input: unknown, rkey?: string): ValidationResult<InstanceRecord> {
  return validateRecord(instanceRecord, input, rkey, (r) => instanceRkey(r.url));
}

export function validateNotifyRecordInput(input: unknown): ValidationResult<NotifyRecordInput> {
  return validate(notifyRecordInput, input);
}
