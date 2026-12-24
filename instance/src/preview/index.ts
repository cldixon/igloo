/** The columns and first rows of one file (docs/spec.md, section 4). */
import type { Preview } from "@igloo/api";
import { ApiError } from "../errors.ts";
import type { FileSpace } from "../files.ts";
import { readParquetApart } from "./apart.ts";
import { compressionOf, formatOf, shortened } from "./format.ts";
import { readDelimited, readJsonLines } from "./text.ts";

const SAMPLE_BYTES = 1024 * 1024;

export async function preview(space: FileSpace, path: string, rows: number): Promise<Preview> {
  const format = formatOf(path);
  const compression = compressionOf(path);
  const textual = format === "csv" || format === "tsv" || format === "jsonl";
  const readable = format === "parquet" ? !compression : textual && (compression ?? "gz") === "gz";
  const { size } = await space.head(path);
  if (!format || !readable) throw notATable();

  let answer: Omit<Preview, "path" | "format">;
  if (format === "parquet") {
    const read = (offset: number, length: number) => space.read(path, offset, length);
    const table = await readParquetApart(size, read, rows);
    if (!table) {
      throw notATable(
        "It can't be read as Parquet, so it may be damaged or use something unusual.",
      );
    }
    answer = { ...table, sampled: false };
  } else {
    const bytes = await space.read(path, 0, SAMPLE_BYTES);
    const { text, cut } =
      compression === "gz"
        ? await gunzip(bytes, size > bytes.length)
        : { text: decode(bytes), cut: size > bytes.length };
    const table =
      format === "jsonl"
        ? readJsonLines(text, cut, rows)
        : readDelimited(text, format === "tsv" ? "\t" : undefined, cut, rows);
    if (!table) throw notATable("One of its first lines isn't JSON.");
    if (cut && table.columns.length === 0)
      throw notATable("Its first record is larger than 1 MiB.");
    const { columns, read } = table;
    answer = {
      columns,
      rows: table.rows.map((row) => row.map(shortened)),
      ...(!cut && { rowCount: read }),
      sampled: cut,
    };
  }
  return { path, format, ...answer };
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

const notATable = (why = "Igloo previews Parquet, CSV, TSV and JSON Lines files.") =>
  new ApiError(422, "NotATable", "This file can't be shown as a table.", { hint: why });
