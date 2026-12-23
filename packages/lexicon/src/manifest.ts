/**
 * The manifest: one JSON document per version, naming every file and its
 * hashes. Its identity is the sha256 of its exact bytes, so keep the bytes you
 * hashed; never re-serialise a manifest someone else wrote.
 */
import { z } from "zod";
import {
  MAX_FILES,
  MAX_MANIFEST_BYTES,
  MAX_SUMMARY_COLUMNS,
  MAX_SUMMARY_FORMATS,
  type HttpsLocation,
  type VersionSummary,
} from "./records.ts";
import {
  blake3Hex,
  column,
  count,
  datetime,
  did,
  fileFormat,
  relativePath,
  sha256Hex,
  slug,
  validate,
  versionNumber,
  type Column,
  type ValidationResult,
} from "./scalars.ts";

/** Everything Igloo writes under a location's root starts with this. */
export const KEY_PREFIX = "igloo/v1";

export const manifestFile = z.object({
  /** What people see. */
  path: relativePath,
  /** The object's key, relative to a location's root. */
  key: relativePath,
  /** Bytes. */
  size: count,
  sha256: sha256Hex,
  blake3: blake3Hex.optional(),
  /** Not always usable: read it through usableOutboard. */
  outboard: z.object({ key: relativePath, size: count }).optional(),
  format: fileFormat.optional(),
  rows: count.optional(),
  schema: z.array(column).max(2000).optional(),
});

export const manifestSchema = z
  .object({
    igloo: z.literal(1),
    owner: did,
    dataset: slug,
    version: versionNumber,
    createdAt: datetime,
    files: z.array(manifestFile).min(1).max(MAX_FILES),
  })
  .superRefine(({ files }, ctx) => {
    for (let i = 1; i < files.length; i++) {
      const order = compareUtf8(files[i - 1]!.path, files[i]!.path);
      if (order < 0) continue;
      ctx.addIssue({
        code: "custom",
        path: ["files", i, "path"],
        message: order === 0 ? "duplicate path" : "files must be sorted by path",
      });
      return;
    }
  });

export type ManifestFile = z.infer<typeof manifestFile>;
export type Manifest = z.infer<typeof manifestSchema>;

/** Outboards cover a file in groups of this many bytes. */
export const OUTBOARD_GROUP_BYTES = 64 * 1024;

/** The exact size of the outboard of a file this big. Zero for a single group. */
export function outboardSize(fileSize: number): number {
  return (Math.max(1, Math.ceil(fileSize / OUTBOARD_GROUP_BYTES)) - 1) * 64;
}

/**
 * The file's outboard with the root hash it is checked against, or null if the
 * file is to be treated as having none: no outboard, no `blake3`, a size that
 * can't be right, or a file of one group, which needs none.
 */
export function usableOutboard({
  size,
  blake3,
  outboard,
}: Pick<ManifestFile, "size" | "blake3" | "outboard">): {
  key: string;
  size: number;
  blake3: string;
} | null {
  if (!blake3 || !outboard || outboard.size === 0) return null;
  if (outboard.size !== outboardSize(size)) return null;
  return { key: outboard.key, size: outboard.size, blake3 };
}

/** Compare two strings by their UTF-8 bytes (JavaScript's `<` compares UTF-16 units). */
export function compareUtf8(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    // Surrogates (d800-dfff) encode code points above every other unit's.
    const rank = (unit: number) => (unit >= 0xd800 && unit <= 0xdfff ? unit + 0x10000 : unit);
    return rank(x) - rank(y);
  }
  return a.length - b.length;
}

export function validateManifest(input: unknown): ValidationResult<Manifest> {
  return validate(manifestSchema, input, "(manifest)");
}

/**
 * Parse and validate a manifest's bytes. This does not check their hash:
 * compare `manifestSha256(bytes)` with the hash you asked for first.
 */
export function parseManifest(bytes: Uint8Array): ValidationResult<Manifest> {
  if (bytes.length > MAX_MANIFEST_BYTES) {
    return { ok: false, errors: ["(manifest): larger than 64 MiB"] };
  }
  let json: unknown;
  try {
    // ignoreBOM keeps a byte order mark in the text, which JSON.parse rejects.
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return { ok: false, errors: ["(manifest): not UTF-8 JSON"] };
  }
  return validateManifest(json);
}

/** Copy a file with its keys in the order the format gives. */
function orderedFile(file: ManifestFile): ManifestFile {
  const { path, key, size, sha256, blake3, outboard, format, rows, schema } = file;
  return {
    path,
    key,
    size,
    sha256,
    blake3,
    outboard: outboard && { key: outboard.key, size: outboard.size },
    format,
    rows,
    schema: schema?.map(({ name, type }) => ({ name, type })),
  };
}

/**
 * Write a manifest: compact JSON, keys in the format's order, files sorted by
 * path. The same manifest always gives the same bytes. Files may be passed in
 * any order; anything else invalid throws, so a bad manifest is never written.
 */
export function serializeManifest(manifest: Manifest): Uint8Array<ArrayBuffer> {
  const { igloo, owner, dataset, version, createdAt, files } = manifest;
  const sorted = files.map(orderedFile).sort((a, b) => compareUtf8(a.path, b.path));
  const ordered: Manifest = { igloo, owner, dataset, version, createdAt, files: sorted };
  const result = validateManifest(ordered);
  if (!result.ok) throw new Error(`Invalid manifest: ${result.errors.join("; ")}`);
  // JSON.stringify leaves out the undefined fields.
  const bytes = new TextEncoder().encode(JSON.stringify(ordered));
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error("Invalid manifest: larger than 64 MiB");
  return bytes;
}

/** The manifest's identity: the lowercase hex sha256 of its exact bytes. */
export async function manifestSha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The summary fields of a version record. Columns are the union by name in
 * first-seen order; a name measured with two types keeps the first.
 */
export function summarizeVersion(manifest: Manifest): VersionSummary {
  const formats = new Set<string>();
  const columns = new Map<string, Column>();
  let bytes = 0;
  let rows: number | undefined;
  for (const file of manifest.files) {
    bytes += file.size;
    if (file.rows !== undefined) rows = (rows ?? 0) + file.rows;
    if (file.format && formats.size < MAX_SUMMARY_FORMATS) formats.add(file.format);
    for (const { name, type } of file.schema ?? []) {
      if (columns.size === MAX_SUMMARY_COLUMNS) break;
      if (!columns.has(name)) columns.set(name, { name, type });
    }
  }
  return {
    files: manifest.files.length,
    bytes,
    ...(rows !== undefined && { rows }),
    ...(formats.size > 0 && { formats: [...formats] }),
    ...(columns.size > 0 && { columns: [...columns.values()] }),
  };
}

export function manifestKey(sha256: string): string {
  return `${KEY_PREFIX}/manifests/${sha256}.json`;
}

export function blobKey(sha256: string): string {
  return `${KEY_PREFIX}/blobs/${sha256.slice(0, 2)}/${sha256}`;
}

export function outboardKey(blake3: string): string {
  return `${KEY_PREFIX}/outboards/${blake3}.obao`;
}

/** Percent-encode everything but RFC 3986 unreserved characters. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The URL of an object in an `https` location. */
export function objectUrl(location: HttpsLocation, key: string): string {
  return `${location.url.replace(/\/+$/, "")}/${key.split("/").map(encodeSegment).join("/")}`;
}

export function manifestUrl(location: HttpsLocation, sha256: string): string {
  return objectUrl(location, manifestKey(sha256));
}

export function fileUrl(location: HttpsLocation, file: Pick<ManifestFile, "key">): string {
  return objectUrl(location, file.key);
}
