/** The columns and first rows of one file (docs/spec.md, section 4). */
import type { Preview } from "@igloo/api";
import { StorageError } from "@igloo/storage";
import { ApiError } from "../errors.ts";
import type { FileSpace } from "../files.ts";
import { compressionOf, formatOf } from "./format.ts";
import { readParquet } from "./parquet.ts";
import { readDelimited, readJsonLines } from "./text.ts";

const SAMPLE_BYTES = 1024 * 1024;
/** Longer texts are cut in a preview. */
const MAX_TEXT = 2000;

export async function preview(space: FileSpace, path: string, rows: number): Promise<Preview> {
  const format = formatOf(path);
  const compression = compressionOf(path);
  const textual = format === "csv" || format === "tsv" || format === "jsonl";
  const readable = format === "parquet" ? !compression : textual && (compression ?? "gz") === "gz";
  const { size } = await space.head(path);
  if (!format || !readable) throw notATable();

  let answer: Omit<Preview, "path" | "format">;
  if (format === "parquet") {
    try {
      const read = (offset: number, length: number) => space.read(path, offset, length);
      answer = { ...(await readParquet(size, read, rows)), sampled: false };
    } catch (error) {
      // The bucket's failures and our own refusals say what they are. The rest is a file that isn't Parquet.
      if (error instanceof ApiError || error instanceof StorageError) throw error;
      throw notATable(
        "It can't be read as Parquet, so it may be damaged or use something unusual.",
      );
    }
  } else {
    const bytes = await space.read(path, 0, SAMPLE_BYTES);
    const { text, cut } =
      compression === "gz"
        ? await gunzip(bytes, size > bytes.length)
        : { text: decode(bytes), cut: size > bytes.length };
    const table =
      format === "jsonl"
        ? readJsonLines(text, cut)
        : readDelimited(text, format === "tsv" ? "\t" : undefined, cut);
    if (!table) throw notATable("One of its first lines isn't JSON.");
    if (cut && table.columns.length === 0)
      throw notATable("Its first record is larger than 1 MiB.");
    const { columns, read } = table;
    answer = {
      columns,
      rows: table.rows.slice(0, rows),
      ...(!cut && { rowCount: read }),
      sampled: cut,
    };
  }
  return { path, format, ...answer, rows: answer.rows.map((row) => row.map(shortened)) };
}

/** The start of a gzip file, unpacked up to the same size, however far that goes. */
async function gunzip(bytes: Uint8Array<ArrayBuffer>, cutAlready: boolean) {
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let cut = cutAlready;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if ((length += value.length) > SAMPLE_BYTES) {
        cut = true;
        break;
      }
    }
  } catch {
    // Expected of a file that was cut. One that breaks before anything came out isn't gzip.
    if (length === 0) throw notATable("It isn't a gzip file.");
    cut = true;
  }
  await reader.cancel().catch(() => {});
  return { text: decode(Buffer.concat(chunks).subarray(0, SAMPLE_BYTES)), cut };
}

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const shortened = (value: unknown): unknown => {
  if (typeof value === "string" && value.length > MAX_TEXT) return `${value.slice(0, MAX_TEXT)}…`;
  if (typeof value === "object" && value !== null) {
    const text = JSON.stringify(value);
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : value;
  }
  return value;
};

const notATable = (why = "Igloo previews Parquet, CSV, TSV and JSON Lines files.") =>
  new ApiError(422, "NotATable", "This file can't be shown as a table.", { hint: why });
