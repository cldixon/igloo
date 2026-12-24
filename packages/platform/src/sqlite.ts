/**
 * SqlDatabase on one SQLite file, through bun:sqlite. Kept out of the package
 * index because it only loads in Bun: import it from `@igloo/platform/sqlite`.
 */
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { SqlDatabase, SqlResult, SqlStatement } from "./sql.ts";

export interface SqliteDatabase extends SqlDatabase {
  readonly path: string;
  /**
   * Write a consistent copy to `toPath`, replacing any earlier one, while this
   * database stays in use. The copy is a plain SQLite file with no side files.
   */
  backup(toPath: string): Promise<void>;
  close(): void;
}

export type OpenOptions = {
  /** How long a write waits for another process or connection to finish its own. */
  busyTimeoutMs?: number;
};

/** Open (creating it and its directory if needed) a database file, or ":memory:". */
export function openDatabase(path: string, { busyTimeoutMs = 5000 }: OpenOptions = {}) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const raw = new Database(path, { create: true, readwrite: true });
  try {
    // First, so that the switch to WAL waits for other openers too.
    raw.run(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    raw.run("PRAGMA journal_mode = WAL");
    // Survive power loss: names, tokens and connections are kept nowhere else.
    raw.run("PRAGMA synchronous = FULL");
    raw.run("PRAGMA foreign_keys = ON");
  } catch (error) {
    raw.close();
    throw error;
  }
  return new BunSqlite(raw, path) as SqliteDatabase;
}

/** Statements kept compiled per database. Code uses a fixed set of queries, well under this. */
const MAX_CACHED = 200;

const READ_ONLY = /^\s*(?:select|explain)\b/i;

class BunSqlite implements SqliteDatabase {
  private readonly cache = new Map<string, Statement>();

  constructor(
    private readonly raw: Database,
    readonly path: string,
  ) {}

  prepare(sql: string): SqlStatement {
    return new BunStatement(this, sql, []);
  }

  async batch<T>(statements: SqlStatement[]): Promise<SqlResult<T>[]> {
    const own = statements.map((statement) => {
      if (!(statement instanceof BunStatement) || statement.db !== this) {
        throw new TypeError("batch() takes statements prepared by the same database");
      }
      return statement;
    });
    const transaction = this.raw.transaction(() => own.map((s) => this.execute<T>(s.sql, s.args)));
    // Writers take the write lock up front: a transaction that starts by
    // reading and upgrades later fails at once instead of waiting its turn.
    return own.every((s) => READ_ONLY.test(s.sql))
      ? transaction.deferred()
      : transaction.immediate();
  }

  async backup(toPath: string): Promise<void> {
    mkdirSync(dirname(toPath), { recursive: true });
    // Into a neighbour first, so a failed backup never destroys the last good one.
    const partial = `${toPath}.${crypto.randomUUID()}.partial`;
    try {
      this.raw.query("VACUUM INTO ?").run(partial);
      renameSync(partial, toPath);
    } finally {
      if (existsSync(partial)) rmSync(partial);
    }
  }

  close(): void {
    for (const statement of this.cache.values()) statement.finalize();
    this.cache.clear();
    this.raw.close();
  }

  execute<T>(sql: string, args: SQLQueryBindings[]): SqlResult<T> {
    const statement = this.compile(sql);
    // bun:sqlite would run a cached statement with its previous values.
    if (args.length !== statement.paramsCount) {
      throw new Error(
        `The statement takes ${statement.paramsCount} values, but ${args.length} were bound`,
      );
    }
    if (statement.columnNames.length === 0) {
      const { changes, lastInsertRowid } = statement.run(...args);
      return result<T>([], changes, Number(lastInsertRowid));
    }
    if (READ_ONLY.test(sql)) return result<T>(statement.all(...args) as T[], 0, 0);
    // INSERT … RETURNING and friends: rows and changes. changes() keeps its
    // old value after a statement that wrote nothing, hence the running total.
    const before = this.counters().total;
    const rows = statement.all(...args) as T[];
    const after = this.counters();
    return result<T>(rows, after.total === before ? 0 : after.changes, after.rowid);
  }

  private counters() {
    return this.compile(
      "SELECT total_changes() AS total, changes() AS changes, last_insert_rowid() AS rowid",
    ).get() as { total: number; changes: number; rowid: number };
  }

  private compile(sql: string): Statement {
    let statement = this.cache.get(sql);
    if (statement) {
      // Move to the end: the map's order is least recently used first.
      this.cache.delete(sql);
    } else {
      statement = this.raw.prepare(sql);
      assertSingle(sql, statement);
      if (this.cache.size >= MAX_CACHED) {
        const [oldest, evicted] = this.cache.entries().next().value!;
        this.cache.delete(oldest);
        evicted.finalize();
      }
    }
    this.cache.set(sql, statement);
    return statement;
  }
}

class BunStatement implements SqlStatement {
  constructor(
    readonly db: BunSqlite,
    readonly sql: string,
    readonly args: SQLQueryBindings[],
  ) {}

  bind(...values: unknown[]): SqlStatement {
    return new BunStatement(this.db, this.sql, values.map(toBinding));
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

/** An undefined value is nearly always a bug, and SQLite would store it as NULL. */
function toBinding(value: unknown, index: number): SQLQueryBindings {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint" && BigInt.asIntN(64, value) === value) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return value as Uint8Array;
  throw new TypeError(`Can't bind value ${index + 1}: unsupported type ${typeof value}`);
}

/** SQLite compiles only the first statement of a string and ignores the rest. Refuse instead. */
function assertSingle(sql: string, statement: Statement): void {
  if (statement.paramsCount > 0) return; // toString() would show the values, not the source.
  const start = sql.indexOf(statement.toString());
  if (start < 0) return;
  const rest = sql
    .slice(start + statement.toString().length)
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "");
  if (/[^\s;]/.test(rest)) {
    statement.finalize();
    throw new Error("Only one SQL statement at a time; use batch() for several");
  }
}
