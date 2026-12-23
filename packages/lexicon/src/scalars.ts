/** Field types shared by the records, the manifest and the API bodies. */
import { z } from "zod";
import { DID_PATTERN, SLUG_PATTERN } from "./uri.ts";

/** RFC 3339 with an offset (`Z` or `+02:00`). */
export const datetime = z.iso.datetime({ offset: true });

/** Hex-encoded sha256, lowercase. */
export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase hex sha256");

/** Hex-encoded BLAKE3 root hash, lowercase. */
export const blake3Hex = z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase hex blake3");

export const did = z.string().regex(DID_PATTERN, "expected a DID");
export const slug = z.string().regex(SLUG_PATTERN, "expected a dataset slug");

/** A count or a number of bytes: an integer JavaScript can hold exactly. */
export const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** Dataset versions count up from 1. */
export const versionNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const encoder = new TextEncoder();

export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/** Text with a limit in characters, meaning Unicode code points, not UTF-16 units. */
export function text(maxChars: number) {
  return z
    .string()
    .refine(
      (s) => s.length <= maxChars || [...s].length <= maxChars,
      `expected at most ${maxChars} characters`,
    );
}

/** Text with a limit in bytes of UTF-8. */
export function textBytes(maxBytes: number) {
  return z
    .string()
    .refine(
      (s) => s.length <= maxBytes && utf8Length(s) <= maxBytes,
      `expected at most ${maxBytes} bytes of UTF-8`,
    );
}

/** JSON can escape half a surrogate pair; such a string has no UTF-8 form. */
export const wellFormed = (s: string) => !/\p{Surrogate}/u.test(s);

/**
 * A relative path: `/`-separated, no empty, `.` or `..` segments, no leading
 * slash, backslashes or control characters, at most 1024 bytes. Also the rule
 * for object keys, so that joining one to a location's root can't leave it.
 */
export const relativePath = textBytes(1024)
  .min(1)
  .refine(
    (p) =>
      !/[\\\p{Cc}]/u.test(p) &&
      wellFormed(p) &&
      p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".."),
    "expected a relative path with no empty, . or .. segments",
  );

/** Parse an https URL (http for this machine only) with no query, fragment or credentials. */
function parseRoot(value: string): URL | null {
  if (!/^https?:\/\/[^\s\\?#@]+$/.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  return url.protocol === "https:" || local ? url : null;
}

/** An https URL that may have a path: the root of a public bucket. */
export const httpsRoot = z
  .string()
  .refine((value) => parseRoot(value) !== null, "expected an https URL with no query");

/**
 * An instance's origin. https only, except http on localhost so a local
 * instance can publish during development.
 */
export const instanceUrl = z
  .string()
  .refine((value) => parseRoot(value)?.pathname === "/", "expected an https origin with no path");

/** File formats igloo can measure and scan. Any other format is just a file. */
export const FILE_FORMATS = ["parquet", "csv", "tsv", "json", "jsonl", "arrow"] as const;
export type FileFormat = (typeof FILE_FORMATS)[number];

/** A file's format: any short name, so a format igloo learns later never hides a record. */
export const fileFormat = z
  .string()
  .regex(/^[a-z0-9]{1,32}$/, "expected 1 to 32 lowercase letters and digits");

/** One column, as measured (never guessed): its name and DuckDB type, e.g. BIGINT. */
export const column = z.object({
  name: z.string().min(1).refine(wellFormed, "expected valid Unicode"),
  type: z.string().min(1).refine(wellFormed, "expected valid Unicode"),
});
export type Column = z.infer<typeof column>;

/** A tag: lowercase words joined by dashes, e.g. time-series. */
export const tag = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "expected a lowercase tag")
  .max(40);

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/** Check any value against a schema; `subject` names the whole value in errors. */
export function validate<T>(
  schema: z.ZodType<T>,
  input: unknown,
  subject = "(record)",
): ValidationResult<T> {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((i) => `${i.path.join(".") || subject}: ${i.message}`),
  };
}
