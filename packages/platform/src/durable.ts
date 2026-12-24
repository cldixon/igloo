/**
 * SqlDatabase on a Durable Object's own SQLite, for the instance on Cloudflare.
 * Like the bun:sqlite one (sqlite.ts) it has one process and one file, so
 * everything written against that holds here.
 */
import { toBinding, type SqlDatabase, type SqlResult, type SqlStatement } from "./sql.ts";

type Value = string | number | null | ArrayBuffer;

/** The parts of `ctx.storage` used here, declared so that this also type-checks in Bun. */
export interface DurableStorageLike {
  sql: {
    exec(
      query: string,
      ...bindings: unknown[]
    ): {
      toArray(): Record<string, Value>[];
      columnNames: string[];
    };
  };
  transactionSync<T>(work: () => T): T;
}

const READ_ONLY = /^\s*(?:select|explain)\b/i;

export function durableDatabase(storage: DurableStorageLike): SqlDatabase {
  return new DurableSql(storage);
}

class DurableSql implements SqlDatabase {
  constructor(private readonly storage: DurableStorageLike) {}

  prepare(sql: string): SqlStatement {
    return new DurableStatement(this, sql, []);
  }

  async batch<T>(statements: SqlStatement[]): Promise<SqlResult<T>[]> {
    const own = statements.map((statement) => {
      if (!(statement instanceof DurableStatement) || statement.db !== this) {
        throw new TypeError("batch() takes statements prepared by the same database");
      }
      return statement;
    });
    return this.storage.transactionSync(() => own.map((s) => this.execute<T>(s.sql, s.args)));
  }

  execute<T>(sql: string, args: unknown[]): SqlResult<T> {
    if (READ_ONLY.test(sql)) {
      return result<T>(this.storage.sql.exec(sql, ...args).toArray() as T[], 0, 0);
    }
    // changes() keeps its old value after a statement that wrote nothing, hence the running total.
    const before = this.counters().total;
    const rows = this.storage.sql.exec(sql, ...args).toArray() as T[];
    const after = this.counters();
    return result<T>(rows, after.total === before ? 0 : after.changes, after.rowid);
  }

  private counters() {
    return this.storage.sql
      .exec("SELECT total_changes() AS total, changes() AS changes, last_insert_rowid() AS rowid")
      .toArray()[0] as { total: number; changes: number; rowid: number };
  }
}

class DurableStatement implements SqlStatement {
  constructor(
    readonly db: DurableSql,
    readonly sql: string,
    readonly args: unknown[],
  ) {}

  bind(...values: unknown[]): SqlStatement {
    // The binding has no 64-bit integers. Nothing stored here needs one.
    const args = values.map(toBinding).map((v) => (typeof v === "bigint" ? Number(v) : v));
    return new DurableStatement(this.db, this.sql, args);
  }

  async first<T>(column?: string): Promise<T | null> {
    const row = this.db.execute<Record<string, unknown>>(this.sql, this.args).results[0];
    if (!row) return null;
    if (column === undefined) return row as T;
    if (!(column in row)) throw new Error(`No column "${column}" in the result`);
    return row[column] as T;
  }

  async all<T>(): Promise<SqlResult<T>> {
    return this.db.execute<T>(this.sql, this.args);
  }

  async run<T>(): Promise<SqlResult<T>> {
    return this.db.execute<T>(this.sql, this.args);
  }
}

function result<T>(results: T[], changes: number, last_row_id: number): SqlResult<T> {
  return { results, success: true, meta: { changes, last_row_id } };
}
