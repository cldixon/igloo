import { migrate, type Migration, type SqlDatabase } from "@igloo/platform";

/** Never edit one that has shipped; add a new one. */
export const MIGRATIONS: Migration[] = [
  {
    name: "0001_start",
    statements: [
      `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      `CREATE TABLE sessions (
        hash TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL
      )`,
      `CREATE TABLE buckets (
        name TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        endpoint TEXT,
        region TEXT NOT NULL,
        bucket TEXT NOT NULL,
        prefix TEXT NOT NULL,
        path_style INTEGER NOT NULL,
        access TEXT NOT NULL,
        delivery TEXT NOT NULL,
        key_hint TEXT NOT NULL,
        sealed_key TEXT NOT NULL,
        managed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_check TEXT
      )`,
      // No reference to buckets: a dataset outlives an IGLOO_S3_* setting that goes missing.
      `CREATE TABLE datasets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL UNIQUE,
        bucket TEXT NOT NULL,
        prefix TEXT NOT NULL,
        title TEXT,
        description TEXT,
        license TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        readme TEXT,
        public INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        stats TEXT,
        problem TEXT,
        counted_at TEXT
      )`,
      `CREATE INDEX datasets_by_bucket ON datasets (bucket)`,
      `CREATE TABLE shares (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        dataset_id INTEGER NOT NULL REFERENCES datasets (id) ON DELETE CASCADE,
        name TEXT,
        path TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_used_at TEXT
      )`,
      `CREATE INDEX shares_by_dataset ON shares (dataset_id)`,
      `CREATE TABLE tokens (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        hint TEXT NOT NULL,
        name TEXT NOT NULL,
        scope TEXT NOT NULL,
        all_datasets INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        last_used_at TEXT
      )`,
      // By id, so a token follows a dataset that is renamed and never fits a new one of the same name.
      `CREATE TABLE token_datasets (
        token_id TEXT NOT NULL REFERENCES tokens (id) ON DELETE CASCADE,
        dataset_id INTEGER NOT NULL REFERENCES datasets (id) ON DELETE CASCADE,
        PRIMARY KEY (token_id, dataset_id)
      )`,
    ],
  },
];

export const prepareDatabase = (db: SqlDatabase) => migrate(db, MIGRATIONS);

export const getSetting = (db: SqlDatabase, key: string) =>
  db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<string>("value");

/** Null removes it. */
export const setSetting = (db: SqlDatabase, key: string, value: string | null) =>
  value === null
    ? db.prepare("DELETE FROM settings WHERE key = ?").bind(key)
    : db
        .prepare(
          "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .bind(key, value);
