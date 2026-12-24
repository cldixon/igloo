const FORMATS: Record<string, string> = {
  parquet: "parquet",
  pq: "parquet",
  csv: "csv",
  tsv: "tsv",
  json: "json",
  jsonl: "jsonl",
  ndjson: "jsonl",
  arrow: "arrow",
  feather: "arrow",
};
const COMPRESSED = /\.(gz|zst|bz2|xz)$/;

/** The format a file's name implies, looking through compression (data.csv.gz is csv). */
export function formatOf(path: string): string | undefined {
  const name = path.toLowerCase().split("/").pop()!.replace(COMPRESSED, "");
  const dot = name.lastIndexOf(".");
  const extension = name.slice(dot + 1);
  return dot > 0 && Object.hasOwn(FORMATS, extension) ? FORMATS[extension] : undefined;
}

export const compressionOf = (path: string): string | undefined =>
  COMPRESSED.exec(path.toLowerCase())?.[1];

/** Longer texts are cut in a preview. */
const MAX_TEXT = 2000;

export const shortened = (value: unknown): unknown => {
  if (typeof value === "string" && value.length > MAX_TEXT) return `${value.slice(0, MAX_TEXT)}…`;
  if (typeof value === "object" && value !== null) {
    const text = JSON.stringify(value);
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : value;
  }
  return value;
};
