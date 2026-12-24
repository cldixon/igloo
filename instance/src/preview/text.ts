/** Reads the start of a CSV, TSV or JSON Lines file, and measures the types of what it read. */
import type { Column } from "@igloo/api";

/** `rows` are only as many as were asked for: a short row still has every column. */
export type Table = { columns: Column[]; rows: unknown[][]; read: number };

const MAX_COLUMNS = 2000;

/**
 * The records of delimited text: quotes, doubled quotes, line breaks inside
 * them, and any line ending. With `cut`, the text stops somewhere in the middle
 * of the file, so its last record is left out.
 */
export function parseDelimited(text: string, delimiter: string, cut: boolean): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  /** Whether this field had quotes: `""` is a field, an empty line isn't a record. */
  let hadQuotes = false;
  const endField = () => {
    record.push(field);
    field = "";
    hadQuotes = false;
  };
  const endRecord = () => {
    const blank = record.length === 0 && field === "" && !hadQuotes;
    if (!blank) {
      endField();
      records.push(record);
    }
    record = [];
  };
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (quoted) {
      const end = text.indexOf('"', i);
      if (end < 0) {
        field += text.slice(i);
        break;
      }
      field += text.slice(i, end);
      quoted = text[end + 1] === '"';
      if (quoted) field += '"';
      i = end + (quoted ? 2 : 1);
    } else if (c === '"' && field === "" && !hadQuotes) {
      quoted = hadQuotes = true;
      i++;
    } else if (c === delimiter) {
      endField();
      i++;
    } else if (c === "\n" || c === "\r") {
      // A line that ends exactly where the text was cut is whole only if the break is too.
      endRecord();
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  if (!cut) endRecord();
  return records;
}

/** The likeliest of the usual delimiters: the one the first lines have most, outside quotes. */
function guessDelimiter(text: string): string {
  const start = text.slice(0, 10_000).replace(/"(?:[^"]|"")*"/g, "");
  const lines = start.split(/\r?\n|\r/).slice(0, 5);
  let best = { delimiter: ",", count: 0 };
  for (const delimiter of [",", ";", "\t", "|"]) {
    const counts = lines.filter(Boolean).map((line) => line.split(delimiter).length - 1);
    const count = Math.min(...counts);
    if (count > best.count && Number.isFinite(count)) best = { delimiter, count };
  }
  return best.delimiter;
}

export function readDelimited(
  text: string,
  delimiter: string | undefined,
  cut: boolean,
  wanted: number,
): Table {
  const plain = text.replace(/^\uFEFF/, "");
  const records = parseDelimited(plain, delimiter ?? guessDelimiter(plain), cut);
  const width = Math.min(
    MAX_COLUMNS,
    records.reduce((most, r) => Math.max(most, r.length), 0),
  );
  const first = records[0] ?? [];
  // The first record names the columns, unless all of it is values.
  const hasNames = first.some((cell) => (typeOf(cell) ?? "VARCHAR") === "VARCHAR");
  const body = hasNames ? records.slice(1) : records;
  const names = uniqueNames(
    Array.from({ length: width }, (_, i) => (hasNames && first[i]?.trim()) || `column${i}`),
  );
  const types = new Types();
  for (const record of body) {
    for (let i = 0; i < Math.min(record.length, width); i++) types.add(i, typeOf(record[i]));
  }
  const columns = names.map((name, i) => ({ name, type: types.of(i) }));
  const rows = body
    .slice(0, wanted)
    .map((r) => columns.map(({ type }, i) => cellValue(r[i], type)));
  return { columns, rows, read: body.length };
}

/** One object to a line. Null when it isn't that. */
export function readJsonLines(text: string, cut: boolean, wanted: number): Table | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (cut) lines.pop();
  const objects: Record<string, unknown>[] = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line, exactly as never);
    } catch {
      return null;
    }
    objects.push(isObject(value) ? value : { value });
  }
  const names = [...new Set(objects.flatMap((o) => Object.keys(o)))].slice(0, MAX_COLUMNS);
  const places = new Map(names.map((name, i) => [name, i]));
  const types = new Types();
  for (const o of objects) {
    for (const [name, value] of Object.entries(o)) {
      const i = places.get(name);
      if (i !== undefined) types.add(i, typeOf(value, true));
    }
  }
  const columns = names.map((name, i) => ({ name, type: types.of(i) }));
  const rows = objects
    .slice(0, wanted)
    .map((o) =>
      columns.map(({ name, type }) => cellValue(Object.hasOwn(o, name) ? o[name] : null, type)),
    );
  return { columns, rows, read: objects.length };
}

/** A whole number in JSON text that a double can't hold. */
class BigText {
  constructor(readonly text: string) {}
}
const exactly = (_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === "number" && context?.source && /^-?\d{16,}$/.test(context.source)
    ? new BigText(context.source)
    : value;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof BigText);

// --- Types --------------------------------------------------------------------

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const TIMESTAMP =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]\d\d(:?\d\d)?)?$/;
const DOUBLE = /^[+-]?((\d+\.?\d*|\.\d+)(e[+-]?\d+)?|inf(inity)?|nan)$/i;
const LARGEST = 2n ** 63n;

/** Undefined for an empty value. In JSON a text is a text: "02139" there isn't a number. */
function typeOf(value: unknown, json = false): string | undefined {
  if (isEmpty(value)) return undefined;
  if (typeof value === "boolean") return "BOOLEAN";
  if (typeof value === "number") return Number.isSafeInteger(value) ? "BIGINT" : "DOUBLE";
  const text = value instanceof BigText ? value.text : value;
  if (typeof text !== "string") return "VARCHAR";
  if (json && value === text) {
    return DATE.test(text) ? "DATE" : TIMESTAMP.test(text) ? "TIMESTAMP" : "VARCHAR";
  }
  if (/^[+-]?\d{1,19}$/.test(text)) {
    const n = BigInt(text.replace("+", ""));
    return n < LARGEST && n >= -LARGEST ? "BIGINT" : "DOUBLE";
  }
  if (/^(true|false)$/i.test(text)) return "BOOLEAN";
  if (DATE.test(text)) return "DATE";
  if (TIMESTAMP.test(text)) return "TIMESTAMP";
  return DOUBLE.test(text) ? "DOUBLE" : "VARCHAR";
}

const isEmpty = (value: unknown) => value === undefined || value === null || value === "";

/**
 * The narrowest type that every value of a column fits. Told only the values there are: rows times
 * columns can be thousands of times more than the file has.
 */
class Types {
  private readonly found: string[] = [];

  add(column: number, type: string | undefined): void {
    if (type) this.found[column] = both(this.found[column] ?? type, type);
  }
  of = (column: number): string => this.found[column] ?? "VARCHAR";
}

function both(a: string, b: string): string {
  if (a === b) return a;
  const pair = [a, b].sort().join();
  return pair === "BIGINT,DOUBLE" ? "DOUBLE" : pair === "DATE,TIMESTAMP" ? "TIMESTAMP" : "VARCHAR";
}

/** As JSON: numbers and booleans as themselves; big integers, dates and times as text. */
function cellValue(value: unknown, type: string): unknown {
  if (isEmpty(value)) return null;
  const text = value instanceof BigText ? value.text : value;
  if (type === "BOOLEAN") return typeof text === "string" ? text.toLowerCase() === "true" : text;
  if (type === "DOUBLE") {
    const n = Number(text);
    return Number.isFinite(n) ? n : String(text);
  }
  return typeof text === "string" ? text : JSON.stringify(text, bigAsText);
}
const bigAsText = (_key: string, value: unknown) => (value instanceof BigText ? value.text : value);

function uniqueNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let unique = name;
    for (let n = 1; used.has(unique); n++) unique = `${name}_${n}`;
    used.add(unique);
    return unique;
  });
}
