/**
 * The database interface everything in igloo is written against.
 * `openDatabase` in `@igloo/platform/sqlite` implements it on a file, and
 * `durableDatabase` in `@igloo/platform/durable` in a Durable Object.
 */
export interface SqlDatabase {
  /** One statement. Nothing is checked or run until first(), all(), run() or batch(). */
  prepare(sql: string): SqlStatement;
  /** Run statements in order in one transaction: all of them take effect, or none. */
  batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlResult<T>[]>;
}

export interface SqlStatement {
  /** A copy of this statement with values for its `?` placeholders. */
  bind(...values: unknown[]): SqlStatement;
  /** The first row, or one column of it; null when there are no rows. */
  first<T = unknown>(column: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<SqlResult<T>>;
  run<T = Record<string, unknown>>(): Promise<SqlResult<T>>;
}

export interface SqlResult<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: {
    /** Rows this statement inserted, updated or deleted. 0 for reads. */
    changes: number;
    last_row_id: number;
  };
}

export type SqlValue = string | number | bigint | null | Uint8Array;

/** An undefined value is nearly always a bug, and SQLite would store it as NULL. */
export function toBinding(value: unknown, index: number): SqlValue {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint" && BigInt.asIntN(64, value) === value) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return value as Uint8Array;
  throw new TypeError(`Can't bind value ${index + 1}: unsupported type ${typeof value}`);
}
