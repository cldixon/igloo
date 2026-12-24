/**
 * SQL in the browser over a dataset's files, with DuckDB-WASM. It asks the
 * files' own addresses for the byte ranges a query needs, so no Igloo server
 * runs SQL.
 */

/** DuckDB-WASM, pinned. */
const DUCKDB = "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0";

export type Result = { columns: string[]; rows: unknown[][] };
export type DuckDB = { query(sql: string): Promise<Result> };

/** Start DuckDB-WASM in a worker. */
export async function loadDuckDB(): Promise<DuckDB> {
  // jsDelivr's +esm endpoint resolves its dependencies.
  const duckdb = await import(/* @vite-ignore */ `${DUCKDB}/+esm`);
  const dist = `${DUCKDB}/dist`;
  const bundle = await duckdb.selectBundle({
    mvp: {
      mainModule: `${dist}/duckdb-mvp.wasm`,
      mainWorker: `${dist}/duckdb-browser-mvp.worker.js`,
    },
    eh: {
      mainModule: `${dist}/duckdb-eh.wasm`,
      mainWorker: `${dist}/duckdb-browser-eh.worker.js`,
    },
  });
  // Web workers can't load cross-origin scripts directly; a same-origin blob can import it.
  const workerUrl = URL.createObjectURL(
    new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }),
  );
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  URL.revokeObjectURL(workerUrl);
  // DuckDB-WASM downloads whole files over HTTP unless told otherwise.
  await db.open({
    filesystem: { forceFullHTTPReads: false },
    query: { castDecimalToDouble: true },
  });
  const connection = await db.connect();
  return {
    async query(sql) {
      const table = await connection.query(sql);
      const fields: { name: string; type: ArrowType }[] = table.schema.fields;
      const columns = fields.map((f) => f.name);
      const rows = table.toArray().map((row: { toJSON(): Record<string, unknown> }) => {
        const values = row.toJSON();
        return fields.map((f) => fromArrow(f.type, values[f.name]));
      });
      return { columns, rows };
    },
  };
}

type ArrowType = { typeId: number; timezone?: string | null };
/** Arrow's numbers for the types it hands over as counts since 1970. */
const DATE = 8;
const TIMESTAMP = 10;

/** Days and times as people write them. Everything else as it came. */
export function fromArrow(type: ArrowType, value: unknown): unknown {
  if (type.typeId !== DATE && type.typeId !== TIMESTAMP) return value;
  if (value === null || value === undefined) return value;
  const at = new Date(Number(value));
  // Years a Date can't hold, such as DuckDB's infinity.
  if (Number.isNaN(at.getTime())) return String(value);
  if (type.typeId === DATE) return at.toISOString().slice(0, 10);
  return moment(at.toISOString()) + (type.timezone ? " UTC" : "");
}

/** 2026-05-01T06:00:00.000Z → 2026-05-01 06:00:00 */
export const moment = (iso: string) =>
  iso.replace(
    /^(\S+)T(\d\d:\d\d:\d\d)(\.\d*?)?0*Z?$/,
    (_, day, time, part) => `${day} ${time}${part && part !== "." ? part : ""}`,
  );

const READERS: Record<string, (address: string) => string> = {
  parquet: (a) => `read_parquet(${a})`,
  csv: (a) => `read_csv(${a})`,
  tsv: (a) => `read_csv(${a}, delim = '\\t')`,
  json: (a) => `read_json(${a})`,
  jsonl: (a) => `read_json(${a}, format = 'newline_delimited')`,
};
const text = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** Whether DuckDB can read files of this format. */
export const queryable = (format: string | undefined): format is string =>
  !!format && Object.hasOwn(READERS, format);

/** A name as SQL writes it. Always in quotes, as "order" is a word of its own. */
export const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** DuckDB's way to read the file at an address: `read_parquet('https://…')`. */
export function reader(url: string, format: string): string {
  const read = queryable(format) && READERS[format];
  if (!read) throw new Error(`DuckDB can't read ${format} files here`);
  return read(text(url));
}

export type Table = { name: string; path: string; url: string; format: string };

/**
 * A table for each file DuckDB can read, named by the file's name without its
 * extensions (2026/flows.parquet → flows), or its path where two would collide.
 */
export function tables(
  files: { path: string; format?: string }[],
  address: (path: string) => string,
): Table[] {
  const readable = files.filter((f) => queryable(f.format));
  const short = (path: string) => path.split("/").pop()!.split(".")[0] || path;
  const uses = new Map<string, number>();
  // DuckDB doesn't tell names apart by their case.
  const key = (path: string) => short(path).toLowerCase();
  for (const { path } of readable) uses.set(key(path), (uses.get(key(path)) ?? 0) + 1);
  return readable.map(({ path, format }) => ({
    name: uses.get(key(path))! > 1 ? path : short(path),
    path,
    url: address(path),
    format: format!,
  }));
}

/** A value from a result, as text for a table's cell. */
export function cell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) return moment(value.toISOString());
  if (typeof value === "object") {
    return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  }
  return String(value);
}
