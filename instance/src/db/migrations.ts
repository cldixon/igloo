import {
  migratedDb,
  OAUTH_MIGRATION,
  WEB_SESSION_MIGRATION,
  type Migration,
} from "@igloo/platform";

/**
 * The instance's tables. Every row that belongs to someone starts with their
 * DID, in single mode too, so there is no query with an implied owner.
 *
 * Nothing here is the only copy of anything published: dataset and version
 * records are in the owner's PDS and manifests in their bucket (see
 * publish/rebuild.ts). Never edit a migration that has shipped; add another.
 */
export const MIGRATIONS: Migration[] = [
  OAUTH_MIGRATION,
  WEB_SESSION_MIGRATION,
  {
    name: "instance_0001",
    statements: [
      `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE accounts (
        did TEXT PRIMARY KEY,
        handle TEXT,
        handle_checked_at INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        hidden INTEGER NOT NULL DEFAULT 0,
        terms_accepted_at TEXT,
        instance_name TEXT,
        instance_description TEXT,
        instance_uri TEXT,
        instance_created_at TEXT
      )`,
      `CREATE TABLE datasets (
        owner TEXT NOT NULL REFERENCES accounts (did),
        slug TEXT NOT NULL,
        private INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('draft', 'published', 'unpublished')),
        space TEXT,
        title TEXT,
        description TEXT,
        license TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        readme TEXT,
        record TEXT,
        locations TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner, slug)
      )`,
      `CREATE TABLE versions (
        owner TEXT NOT NULL,
        slug TEXT NOT NULL,
        number INTEGER NOT NULL,
        manifest_sha256 TEXT NOT NULL,
        manifest_size INTEGER NOT NULL,
        record TEXT NOT NULL,
        uri TEXT NOT NULL,
        published INTEGER NOT NULL,
        license TEXT,
        terms_accepted_at TEXT,
        PRIMARY KEY (owner, slug, number),
        FOREIGN KEY (owner, slug) REFERENCES datasets (owner, slug) ON DELETE CASCADE
      )`,
      `CREATE TABLE drafts (
        owner TEXT NOT NULL,
        slug TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner, slug),
        FOREIGN KEY (owner, slug) REFERENCES datasets (owner, slug) ON DELETE CASCADE
      )`,
      `CREATE TABLE draft_files (
        owner TEXT NOT NULL,
        slug TEXT NOT NULL,
        path TEXT NOT NULL,
        id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('uploading', 'processing', 'ready', 'failed')),
        error TEXT,
        key TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT,
        blake3 TEXT,
        outboard_key TEXT,
        outboard_size INTEGER,
        format TEXT,
        rows INTEGER,
        schema TEXT,
        upload_id TEXT,
        etag TEXT,
        added_at TEXT NOT NULL,
        PRIMARY KEY (owner, slug, path),
        FOREIGN KEY (owner, slug) REFERENCES drafts (owner, slug) ON DELETE CASCADE
      )`,
      `CREATE TABLE multipart_uploads (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        slug TEXT NOT NULL,
        key TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE objects (
        owner TEXT NOT NULL,
        key TEXT NOT NULL,
        size INTEGER NOT NULL,
        reserved_at INTEGER NOT NULL,
        PRIMARY KEY (owner, key)
      )`,
      `CREATE TABLE tokens (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL,
        datasets TEXT NOT NULL,
        actions TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        last_used_at TEXT
      )`,
      `CREATE INDEX tokens_by_owner ON tokens (owner)`,
      `CREATE TABLE members (
        owner TEXT NOT NULL,
        slug TEXT NOT NULL,
        did TEXT NOT NULL,
        handle TEXT,
        PRIMARY KEY (owner, slug, did)
      )`,
      `CREATE TABLE gate_log (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        owner TEXT NOT NULL,
        dataset TEXT,
        action TEXT NOT NULL,
        reader TEXT,
        version INTEGER,
        files INTEGER,
        allowed INTEGER NOT NULL,
        reason TEXT
      )`,
      `CREATE INDEX gate_log_by_owner ON gate_log (owner, id)`,
    ],
  },
  {
    name: "instance_0002",
    statements: [
      // Which wording of the terms was accepted. What was accepted before is asked again.
      `ALTER TABLE accounts ADD COLUMN terms_version TEXT`,
      `ALTER TABLE versions ADD COLUMN terms_version TEXT`,
    ],
  },
  {
    name: "instance_0003",
    statements: [`ALTER TABLE draft_files ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`],
  },
];

export const migrated = migratedDb(MIGRATIONS);
