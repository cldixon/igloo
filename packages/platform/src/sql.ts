/**
 * The database interface everything in igloo is written against: the small
 * part of Cloudflare D1's API the code grew up with. `openDatabase` in
 * `@igloo/platform/sqlite` is the implementation; a D1 binding also fits.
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
