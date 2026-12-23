/**
 * The retired `dataDir` record. Kept only so the instance and the main site
 * compile until they are ported to `dataset` and `version`; delete it then.
 */
import { z } from "zod";
import { NSID } from "./nsid.ts";
import {
  datetime,
  instanceUrl,
  relativePath,
  sha256Hex,
  tag,
  validate,
  type ValidationResult,
} from "./scalars.ts";
import { SLUG_PATTERN } from "./uri.ts";

/** @deprecated Use `manifestFile`. */
export const dataFile = z.object({
  path: relativePath,
  /** Bytes. */
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sha256: sha256Hex,
  format: z.string().min(1).max(32).optional(),
  rows: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  schema: z
    .array(z.object({ name: z.string().min(1).max(256), type: z.string().min(1).max(128) }))
    .max(2000)
    .optional(),
});

/** @deprecated A dataset's README is a field of its record. */
export const readmeRef = z.object({
  path: relativePath,
  sha256: sha256Hex,
});

/** @deprecated Use `datasetRecord` and `versionRecord`. */
export const dataDirRecord = z
  .object({
    $type: z.literal(NSID.dataDir),
    name: z.string().regex(SLUG_PATTERN, "expected a data dir slug"),
    instance: instanceUrl,
    files: z.array(dataFile).min(1).max(1000),
    createdAt: datetime,
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(3000).optional(),
    license: z.string().min(1).max(100).optional(),
    readme: readmeRef.optional(),
    tags: z.array(tag).max(20).optional(),
  })
  .superRefine((record, ctx) => {
    const paths = new Set<string>();
    record.files.forEach((file, i) => {
      if (paths.has(file.path)) {
        ctx.addIssue({ code: "custom", path: ["files", i, "path"], message: "duplicate path" });
      }
      paths.add(file.path);
    });
    if (record.readme && paths.has(record.readme.path)) {
      ctx.addIssue({
        code: "custom",
        path: ["readme", "path"],
        message: "the README is hashed separately and must not be listed in files",
      });
    }
  });

/** @deprecated Use `ManifestFile`. */
export type DataFile = z.infer<typeof dataFile>;
/** @deprecated Use `DatasetRecord` and `VersionRecord`. */
export type DataDirRecord = z.infer<typeof dataDirRecord>;

/** @deprecated Use `validateDataset` and `validateVersion`. */
export function validateDataDir(input: unknown): ValidationResult<DataDirRecord> {
  return validate(dataDirRecord, input);
}
