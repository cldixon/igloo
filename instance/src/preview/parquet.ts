/** Reads a Parquet file's footer and first rows, with range requests. */
import type { Column } from "@igloo/api";
import {
  parquetMetadataAsync,
  parquetReadObjects,
  parquetSchema,
  type AsyncBuffer,
  type FileMetaData,
} from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { ApiError } from "../errors.ts";

type Element = {
  name: string;
  type?: string;
  converted_type?: string;
  logical_type?: { type: string; [key: string]: unknown };
  repetition_type?: string;
  precision?: number;
  scale?: number;
};
type Node = { element: Element; children: Node[] };

/** Everything one preview may download. */
const MAX_BYTES = 96 * 1024 * 1024;
/** How much of a column to fetch when the file has no index of its pages. */
const COLUMN_BYTES = 8 * 1024 * 1024;

export async function readParquet(
  size: number,
  read: (offset: number, length: number) => Promise<Uint8Array<ArrayBuffer>>,
  rows: number,
): Promise<{ columns: Column[]; rows: unknown[][]; rowCount: number }> {
  let left = MAX_BYTES;
  const file: AsyncBuffer = {
    byteLength: size,
    async slice(start, end = size) {
      if ((left -= end - start) < 0) {
        throw new ApiError(413, "TooLarge", "This file's rows are too large to preview.", {
          hint: "Query it, or download it.",
        });
      }
      const bytes = await read(start, end - start);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
  const metadata = await parquetMetadataAsync(file);
  const nodes = (parquetSchema(metadata) as unknown as Node).children;
  const columns = nodes.map((node) => ({ name: node.element.name, type: duckdbType(node) }));
  const rowCount = Number(metadata.num_rows);
  const group = metadata.row_groups.find((g) => g.num_rows > 0n);
  if (!group || columns.length === 0) return { columns, rows: [], rowCount };

  const units = takeRaw(nodes);
  shorten(group, nodes);
  const objects = await parquetReadObjects({
    file,
    metadata,
    rowEnd: Math.min(rows, Number(group.num_rows)),
    useOffsetIndex: true,
    compressors,
    // Bytes that aren't marked as text aren't text.
    utf8: false,
    parsers: PARSERS,
  });
  return {
    columns,
    rows: objects.map((row) => columns.map(({ name }) => cell(row[name], units.get(name)))),
    rowCount,
  };
}

/** Pages are read in order and only until there are enough rows, so the start of a flat column is enough. */
function shorten(group: FileMetaData["row_groups"][number], nodes: Node[]): void {
  const repeated = new Set(
    nodes.filter((n) => n.element.repetition_type === "REPEATED").map((n) => n.element.name),
  );
  for (const { meta_data: meta, offset_index_offset: index } of group.columns) {
    if (!meta || index || meta.path_in_schema.length > 1) continue;
    if (repeated.has(meta.path_in_schema[0]!)) continue;
    if (meta.total_compressed_size > COLUMN_BYTES) {
      meta.total_compressed_size = BigInt(COLUMN_BYTES);
    }
  }
}

type Unit = { decimals: number } | { perSecond: bigint };

/** hyparquet makes decimals doubles, which loses digits, and leaves times as they are. Take both raw. */
function takeRaw(nodes: Node[]): Map<string, Unit> {
  const units = new Map<string, Unit>();
  for (const { element, children } of nodes) {
    if (children.length > 0 || element.repetition_type === "REPEATED") continue;
    const { logical_type: logical, converted_type: converted } = element;
    if (converted === "DECIMAL" || logical?.type === "DECIMAL") {
      units.set(element.name, { decimals: Number(element.scale ?? logical?.scale ?? 0) });
      delete element.converted_type;
      delete element.logical_type;
    } else if (logical?.type === "TIME" || converted?.startsWith("TIME_")) {
      const unit = String(logical?.unit ?? converted!.slice("TIME_".length));
      const digits = unit === "NANOS" ? 9 : unit === "MICROS" ? 6 : 3;
      units.set(element.name, { perSecond: 10n ** BigInt(digits) });
    }
  }
  return units;
}

const iso = (ms: number, more = ""): string => {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "out of range";
  return more ? date.toISOString().replace(/\.\d+Z$/, `.${more}Z`) : date.toISOString();
};
/** A fraction of a second given in units of 10^-digits. Beyond milliseconds only when it is needed. */
function fromUnits(value: bigint, digits: 6 | 9): string {
  const perSecond = 10n ** BigInt(digits);
  const fraction = ((value % perSecond) + perSecond) % perSecond;
  const ms =
    Number((value - fraction) / (perSecond / 1000n)) + Number(fraction) / 10 ** (digits - 3);
  const text = String(fraction).padStart(digits, "0");
  return iso(Math.floor(ms), /^0*$/.test(text.slice(3)) ? "" : text.replace(/0+$/, ""));
}

const PARSERS = {
  timestampFromMilliseconds: (value: bigint) => iso(Number(value)),
  timestampFromMicroseconds: (value: bigint) => fromUnits(value, 6),
  timestampFromNanoseconds: (value: bigint) => fromUnits(value, 9),
  dateFromDays: (days: number) => iso(days * 86_400_000).slice(0, 10),
} as never;

/** One value as JSON: big integers, decimals, dates and times as text. */
function cell(value: unknown, unit: Unit | undefined): unknown {
  if (value === null || value === undefined || !unit) return plain(value);
  if ("decimals" in unit) return decimal(value, unit.decimals);
  const nanos = (BigInt(value as number | bigint) * 1_000_000_000n) / unit.perSecond;
  return fromUnits(nanos, 9).slice(11, -1);
}

function plain(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (value instanceof Uint8Array) return `<${value.length} bytes>`;
  if (value instanceof Date) return iso(value.getTime());
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as number[], plain);
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, plain(v)]));
  }
  return value;
}

function decimal(value: unknown, scale: number): string {
  const units =
    value instanceof Uint8Array
      ? value.length
        ? BigInt.asIntN(value.length * 8, BigInt(`0x${value.toHex()}`))
        : 0n
      : BigInt(value as number | bigint);
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, "0");
  const point = digits.length - scale;
  const text = scale > 0 ? `${digits.slice(0, point)}.${digits.slice(point)}` : digits;
  return units < 0n ? `-${text}` : text;
}

/** A Parquet column's type, named the way DuckDB names it. */
function duckdbType({ element, children }: Node): string {
  const logical = element.logical_type;
  const converted = element.converted_type;
  if (children.length > 0) {
    if (logical?.type === "LIST" || converted === "LIST") return "LIST";
    if (logical?.type === "MAP" || converted === "MAP" || converted === "MAP_KEY_VALUE")
      return "MAP";
    return "STRUCT";
  }
  switch (logical?.type) {
    case "STRING":
    case "ENUM":
      return "VARCHAR";
    case "JSON":
      return "JSON";
    case "UUID":
      return "UUID";
    case "DATE":
      return "DATE";
    case "TIME":
      return "TIME";
    case "TIMESTAMP":
      return "TIMESTAMP";
    case "DECIMAL":
      return `DECIMAL(${logical.precision ?? element.precision},${logical.scale ?? element.scale ?? 0})`;
    case "INTEGER": {
      const bits = Number(logical.bitWidth ?? 32);
      const signed = logical.isSigned !== false;
      const name = { 8: "TINYINT", 16: "SMALLINT", 32: "INTEGER", 64: "BIGINT" }[bits] ?? "BIGINT";
      return signed ? name : `U${name}`;
    }
    case "FLOAT16":
      return "FLOAT";
  }
  switch (converted) {
    case "UTF8":
    case "ENUM":
      return "VARCHAR";
    case "JSON":
      return "JSON";
    case "DATE":
      return "DATE";
    case "TIMESTAMP_MILLIS":
    case "TIMESTAMP_MICROS":
      return "TIMESTAMP";
    case "TIME_MILLIS":
    case "TIME_MICROS":
      return "TIME";
    case "DECIMAL":
      return `DECIMAL(${element.precision},${element.scale ?? 0})`;
    case "INT_8":
      return "TINYINT";
    case "INT_16":
      return "SMALLINT";
    case "INT_32":
      return "INTEGER";
    case "INT_64":
      return "BIGINT";
    case "UINT_8":
      return "UTINYINT";
    case "UINT_16":
      return "USMALLINT";
    case "UINT_32":
      return "UINTEGER";
    case "UINT_64":
      return "UBIGINT";
  }
  switch (element.type) {
    case "BOOLEAN":
      return "BOOLEAN";
    case "INT32":
      return "INTEGER";
    case "INT64":
      return "BIGINT";
    case "INT96":
      return "TIMESTAMP";
    case "FLOAT":
      return "FLOAT";
    case "DOUBLE":
      return "DOUBLE";
    case "BYTE_ARRAY":
    case "FIXED_LEN_BYTE_ARRAY":
      return "BLOB";
    default:
      return "UNKNOWN";
  }
}
