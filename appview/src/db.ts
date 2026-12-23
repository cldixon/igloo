/**
 * The main site's database: one SQLite file with four kinds of table.
 *
 * - The index (`owners`, `datasets`, `versions`, `instances` and what is
 *   derived from them). A cache of public records: the network can rebuild it.
 * - Moderation (`publishers`, `hidden_datasets`, `moderation_log`, `reports`).
 *   Decisions by admins, which exist nowhere else. Indexing never writes these.
 * - Jobs.
 * - Sign-in and settings.
 *
 * What the public may see is decided once, by the `visible_*` views. Only
 * queries.ts reads the index for the public, and only through them.
 */
import {
  OAUTH_MIGRATION,
  WEB_SESSION_MIGRATION,
  migratedDb,
  type Migration,
} from "@igloo/platform";

const MIGRATIONS: Migration[] = [
  {
    name: "site_0001_index",
    statements: [
      `CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE owners (
        did TEXT PRIMARY KEY,
        handle TEXT UNIQUE,
        display_name TEXT,
        avatar TEXT,
        pds TEXT,
        first_seen_at INTEGER NOT NULL,
        refreshed_at INTEGER NOT NULL
      )`,
      `CREATE TABLE datasets (
        id INTEGER PRIMARY KEY,
        did TEXT NOT NULL,
        slug TEXT NOT NULL,
        cid TEXT NOT NULL,
        record TEXT NOT NULL,
        latest_version INTEGER,
        latest_manifest TEXT,
        sort_at INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL,
        UNIQUE (did, slug)
      )`,
      `CREATE INDEX datasets_by_sort ON datasets (sort_at DESC, id DESC)`,
      `CREATE TABLE versions (
        did TEXT NOT NULL,
        slug TEXT NOT NULL,
        version INTEGER NOT NULL,
        cid TEXT NOT NULL,
        manifest TEXT NOT NULL,
        record TEXT NOT NULL,
        indexed_at INTEGER NOT NULL,
        PRIMARY KEY (did, slug, version)
      ) WITHOUT ROWID`,
      `CREATE TABLE instances (
        did TEXT NOT NULL,
        host TEXT NOT NULL,
        cid TEXT NOT NULL,
        record TEXT NOT NULL,
        indexed_at INTEGER NOT NULL,
        PRIMARY KEY (did, host)
      )`,
      // Derived from a dataset and its latest version, for search.
      `CREATE TABLE dataset_columns (
        dataset_id INTEGER NOT NULL REFERENCES datasets (id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        type TEXT NOT NULL COLLATE NOCASE
      )`,
      `CREATE INDEX dataset_columns_by_name ON dataset_columns (name, dataset_id)`,
      `CREATE INDEX dataset_columns_by_dataset ON dataset_columns (dataset_id)`,
      `CREATE TABLE dataset_tags (
        dataset_id INTEGER NOT NULL REFERENCES datasets (id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY (dataset_id, tag)
      ) WITHOUT ROWID`,
      `CREATE INDEX dataset_tags_by_tag ON dataset_tags (tag)`,
      `CREATE TABLE dataset_formats (
        dataset_id INTEGER NOT NULL REFERENCES datasets (id) ON DELETE CASCADE,
        format TEXT NOT NULL,
        PRIMARY KEY (dataset_id, format)
      ) WITHOUT ROWID`,
      `CREATE INDEX dataset_formats_by_format ON dataset_formats (format)`,
      `CREATE VIRTUAL TABLE dataset_text USING fts5 (
        slug, title, handle, tags, description, readme,
        tokenize = 'porter unicode61 remove_diacritics 2'
      )`,
      `CREATE TRIGGER datasets_text_delete AFTER DELETE ON datasets BEGIN
        DELETE FROM dataset_text WHERE rowid = old.id;
      END`,
    ],
  },
  {
    name: "site_0002_moderation",
    statements: [
      // No row means pending: a publisher nobody has looked at yet.
      `CREATE TABLE publishers (
        did TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'blocked')),
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE hidden_datasets (
        did TEXT NOT NULL,
        slug TEXT NOT NULL,
        reason TEXT NOT NULL,
        hidden_at INTEGER NOT NULL,
        PRIMARY KEY (did, slug)
      )`,
      `CREATE TABLE moderation_log (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        did TEXT,
        slug TEXT,
        reason TEXT NOT NULL
      )`,
      `CREATE TABLE reports (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        did TEXT NOT NULL,
        slug TEXT,
        reason TEXT NOT NULL,
        details TEXT NOT NULL,
        contact TEXT,
        closed_at INTEGER
      )`,
      `CREATE INDEX reports_open ON reports (closed_at, at)`,
      `CREATE VIEW visible_owners AS
        SELECT o.* FROM owners o
        JOIN publishers p ON p.did = o.did AND p.state = 'approved'`,
      `CREATE VIEW visible_datasets AS
        SELECT d.*, o.handle AS handle FROM datasets d
        JOIN visible_owners o ON o.did = d.did
        WHERE NOT EXISTS (
          SELECT 1 FROM hidden_datasets h WHERE h.did = d.did AND h.slug = d.slug
        )`,
      `CREATE VIEW visible_versions AS
        SELECT v.*, d.id AS dataset_id FROM versions v
        JOIN visible_datasets d ON d.did = v.did AND d.slug = v.slug`,
      `CREATE VIEW visible_instances AS
        SELECT i.*, o.handle AS handle FROM instances i
        JOIN visible_owners o ON o.did = i.did`,
    ],
  },
  {
    name: "site_0003_jobs",
    statements: [
      `CREATE TABLE jobs (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        repo TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        again INTEGER NOT NULL DEFAULT 0,
        run_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        error TEXT,
        UNIQUE (kind, key)
      )`,
      `CREATE INDEX jobs_due ON jobs (state, run_at)`,
      `CREATE INDEX jobs_by_repo ON jobs (repo, state)`,
    ],
  },
];

export const ALL_MIGRATIONS = [OAUTH_MIGRATION, WEB_SESSION_MIGRATION, ...MIGRATIONS];
export const migrated = migratedDb(ALL_MIGRATIONS);
