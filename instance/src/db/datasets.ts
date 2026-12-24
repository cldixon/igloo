/** Datasets, versions and drafts, always looked up by (owner, slug). */
import {
  pinnedName,
  type Column,
  type DatasetMeta,
  type DatasetRecord,
  type Location,
  type ManifestFile,
  type ManifestRef,
  type VersionRecord,
} from "@igloo/lexicon";
import type { SqlDatabase, SqlStatement } from "@igloo/platform";
import type { PublishedDataset } from "../gate/index.ts";
import type { Dataset, DatasetState, DraftFile, Version } from "../shared/types.ts";

export type DatasetRow = {
  owner: string;
  slug: string;
  private: number;
  state: DatasetState;
  space: string | null;
  title: string | null;
  description: string | null;
  license: string | null;
  tags: string;
  readme: string | null;
  /** The dataset record's exact JSON, while it is published. */
  record: string | null;
  /** The locations this instance put in the record. Others in it aren't ours to change. */
  locations: string;
  created_at: string;
  updated_at: string;
};

export type VersionRow = {
  owner: string;
  slug: string;
  number: number;
  manifest_sha256: string;
  manifest_size: number;
  record: string;
  uri: string;
  published: number;
};

export type DraftFileRow = {
  attempts: number;
  owner: string;
  slug: string;
  path: string;
  id: string;
  status: DraftFile["status"];
  error: string | null;
  key: string;
  size: number;
  sha256: string | null;
  blake3: string | null;
  outboard_key: string | null;
  outboard_size: number | null;
  format: string | null;
  rows: number | null;
  schema: string | null;
  upload_id: string | null;
  etag: string | null;
  added_at: string;
};

const META_FIELDS = ["title", "description", "license", "readme"] as const;

export function rowMeta(row: DatasetRow): DatasetMeta {
  const meta: DatasetMeta = {};
  for (const field of META_FIELDS) if (row[field]) meta[field] = row[field];
  const tags = JSON.parse(row.tags) as string[];
  if (tags.length > 0) meta.tags = tags;
  return meta;
}

export function getDataset(db: SqlDatabase, owner: string, slug: string) {
  return db
    .prepare("SELECT * FROM datasets WHERE owner = ? AND slug = ?")
    .bind(owner, slug)
    .first<DatasetRow>();
}

export async function listDatasets(db: SqlDatabase, owner: string): Promise<DatasetRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM datasets WHERE owner = ? ORDER BY updated_at DESC, slug")
    .bind(owner)
    .all<DatasetRow>();
  return results;
}

/** Newest first. `published` leaves out versions from before an unpublish. */
export async function listVersions(
  db: SqlDatabase,
  owner: string,
  slug: string,
  { published = true } = {},
): Promise<VersionRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM versions WHERE owner = ? AND slug = ? AND published >= ?
       ORDER BY number DESC`,
    )
    .bind(owner, slug, published ? 1 : 0)
    .all<VersionRow>();
  return results;
}

/** The highest version number ever used, so a number never means two things. */
export async function lastVersion(db: SqlDatabase, owner: string, slug: string) {
  return db
    .prepare("SELECT * FROM versions WHERE owner = ? AND slug = ? ORDER BY number DESC LIMIT 1")
    .bind(owner, slug)
    .first<VersionRow>();
}

export const manifestRefOf = (v: VersionRow): ManifestRef => ({
  sha256: v.manifest_sha256,
  size: v.manifest_size,
});

export function insertDataset(
  db: SqlDatabase,
  owner: string,
  slug: string,
  { isPrivate, meta = {} }: { isPrivate: boolean; meta?: DatasetMeta },
): SqlStatement {
  const now = new Date().toISOString();
  return db
    .prepare(
      `INSERT INTO datasets (owner, slug, private, state, title, description, license, tags, readme,
         created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      owner,
      slug,
      isPrivate,
      meta.title || null,
      meta.description || null,
      meta.license || null,
      JSON.stringify(meta.tags ?? []),
      meta.readme || null,
      now,
      now,
    );
}

/** Replace the descriptive fields. */
export function setMeta(
  db: SqlDatabase,
  owner: string,
  slug: string,
  meta: DatasetMeta,
): SqlStatement {
  return db
    .prepare(
      `UPDATE datasets SET title = ?, description = ?, license = ?, tags = ?, readme = ?,
         updated_at = ? WHERE owner = ? AND slug = ?`,
    )
    .bind(
      meta.title || null,
      meta.description || null,
      meta.license || null,
      JSON.stringify(meta.tags ?? []),
      meta.readme || null,
      new Date().toISOString(),
      owner,
      slug,
    );
}

/** Note that this record is now the published one. */
export function setPublished(
  db: SqlDatabase,
  owner: string,
  slug: string,
  p: { isPrivate: boolean; space?: string; record: object; locations: Location[] },
): SqlStatement {
  return db
    .prepare(
      `UPDATE datasets SET state = 'published', private = ?, space = ?, record = ?, locations = ?,
         updated_at = ? WHERE owner = ? AND slug = ?`,
    )
    .bind(
      p.isPrivate,
      p.space ?? null,
      JSON.stringify(p.record),
      JSON.stringify(p.locations),
      new Date().toISOString(),
      owner,
      slug,
    );
}

/** The records are gone. Version numbers are kept, so they aren't used again. */
export function setUnpublished(db: SqlDatabase, owner: string, slug: string): SqlStatement[] {
  return [
    db
      .prepare(
        `UPDATE datasets SET state = 'unpublished', record = NULL, locations = '[]', updated_at = ?
         WHERE owner = ? AND slug = ?`,
      )
      .bind(new Date().toISOString(), owner, slug),
    db.prepare("UPDATE versions SET published = 0 WHERE owner = ? AND slug = ?").bind(owner, slug),
  ];
}

export function saveVersion(
  db: SqlDatabase,
  owner: string,
  slug: string,
  v: {
    record: VersionRecord | Record<string, unknown>;
    uri: string;
    license?: string;
    terms?: { version: string; acceptedAt: string };
  },
): SqlStatement {
  const { version, manifest } = v.record as VersionRecord;
  return db
    .prepare(
      `INSERT OR REPLACE INTO versions
         (owner, slug, number, manifest_sha256, manifest_size, record, uri, published, license,
          terms_accepted_at, terms_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .bind(
      owner,
      slug,
      version,
      manifest.sha256,
      manifest.size,
      JSON.stringify(v.record),
      v.uri,
      v.license ?? null,
      v.terms?.acceptedAt ?? null,
      v.terms?.version ?? null,
    );
}

/** What the gate may know about a dataset: only what is published. */
export async function findPublished(
  db: SqlDatabase,
  owner: string,
  slug: string,
): Promise<PublishedDataset | null> {
  const row = await db
    .prepare(
      `SELECT d.private, d.space FROM datasets d JOIN accounts a ON a.did = d.owner
       WHERE d.owner = ? AND d.slug = ? AND d.state = 'published' AND a.hidden = 0`,
    )
    .bind(owner, slug)
    .first<Pick<DatasetRow, "private" | "space">>();
  if (!row) return null;
  return {
    private: row.private !== 0,
    ...(row.space && { space: row.space }),
    async load() {
      const now = await getDataset(db, owner, slug);
      // Made private or unpublished since it was looked up: the answer was for how it was.
      if (now?.state !== "published" || now.private !== row.private || !now.record) return null;
      return {
        record: JSON.parse(now.record) as DatasetRecord,
        versions: (await listVersions(db, owner, slug)).map((v) => ({
          version: v.number,
          manifest: manifestRefOf(v),
          record: JSON.parse(v.record) as VersionRecord,
        })),
      };
    },
  };
}

export const toVersion = (v: VersionRow): Version => ({
  version: v.number,
  manifest: manifestRefOf(v),
  uri: v.uri,
  pinned: pinnedName(v.owner, v.slug, v.manifest_sha256),
  record: JSON.parse(v.record) as VersionRecord,
});

/** Where a published dataset's record says its files are, and which of those are this instance. */
function locationsOf(row: DatasetRow): NonNullable<Dataset["locations"]> {
  const own = JSON.parse(row.locations) as Location[];
  const { locations } = JSON.parse(row.record!) as DatasetRecord;
  return locations.map(({ type, url }) => ({
    type,
    url,
    own: own.some((l) => l.type === type && l.url === url),
  }));
}

/** A dataset as the console shows it. */
export async function toDataset(db: SqlDatabase, row: DatasetRow): Promise<Dataset> {
  const [latest] = await listVersions(db, row.owner, row.slug);
  const draft = await db
    .prepare(
      `SELECT count(f.id) AS files, coalesce(sum(f.size), 0) AS bytes,
         coalesce(sum(f.status IN ('uploading', 'processing')), 0) AS pending,
         coalesce(sum(f.status = 'failed'), 0) AS failed
       FROM drafts d LEFT JOIN draft_files f ON f.owner = d.owner AND f.slug = d.slug
       WHERE d.owner = ? AND d.slug = ? GROUP BY d.slug`,
    )
    .bind(row.owner, row.slug)
    .first<NonNullable<Dataset["draft"]>>();
  return {
    slug: row.slug,
    private: row.private !== 0,
    state: row.state,
    tags: [],
    ...rowMeta(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(latest && { latest: toVersion(latest) }),
    ...(row.record && { locations: locationsOf(row) }),
    ...(draft && { draft }),
  };
}

// --- Drafts ---

export function getDraft(db: SqlDatabase, owner: string, slug: string) {
  return db
    .prepare("SELECT * FROM drafts WHERE owner = ? AND slug = ?")
    .bind(owner, slug)
    .first<{ created_at: string }>();
}

export function insertDraft(db: SqlDatabase, owner: string, slug: string): SqlStatement {
  return db
    .prepare("INSERT OR IGNORE INTO drafts (owner, slug, created_at) VALUES (?, ?, ?)")
    .bind(owner, slug, new Date().toISOString());
}

export function deleteDraft(db: SqlDatabase, owner: string, slug: string): SqlStatement {
  return db.prepare("DELETE FROM drafts WHERE owner = ? AND slug = ?").bind(owner, slug);
}

export async function draftFiles(db: SqlDatabase, owner: string, slug: string) {
  const { results } = await db
    .prepare("SELECT * FROM draft_files WHERE owner = ? AND slug = ? ORDER BY path")
    .bind(owner, slug)
    .all<DraftFileRow>();
  return results;
}

/** Add a file to a draft. A file already at that path is replaced. */
export function putDraftFile(
  db: SqlDatabase,
  file: Pick<DraftFileRow, "owner" | "slug" | "path" | "status" | "key" | "size"> &
    Partial<DraftFileRow>,
): { id: string; statement: SqlStatement } {
  const id = file.id ?? crypto.randomUUID();
  const statement = db
    .prepare(
      `INSERT OR REPLACE INTO draft_files (owner, slug, path, id, status, key, size, sha256, blake3,
         outboard_key, outboard_size, format, rows, schema, upload_id, etag, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      file.owner,
      file.slug,
      file.path,
      id,
      file.status,
      file.key,
      file.size,
      file.sha256 ?? null,
      file.blake3 ?? null,
      file.outboard_key ?? null,
      file.outboard_size ?? null,
      file.format ?? null,
      file.rows ?? null,
      file.schema ?? null,
      file.upload_id ?? null,
      file.etag ?? null,
      new Date().toISOString(),
    );
  return { id, statement };
}

/** A manifest's file as a finished draft file: how a new version re-uses the last one's. */
export function fileFromManifest(
  owner: string,
  slug: string,
  f: ManifestFile,
): Parameters<typeof putDraftFile>[1] {
  return {
    owner,
    slug,
    path: f.path,
    status: "ready",
    key: f.key,
    size: f.size,
    sha256: f.sha256,
    blake3: f.blake3 ?? null,
    outboard_key: f.outboard?.key ?? null,
    outboard_size: f.outboard?.size ?? null,
    format: f.format ?? null,
    rows: f.rows ?? null,
    schema: f.schema ? JSON.stringify(f.schema) : null,
  };
}

/** The reverse, for a file that is ready. */
export function fileToManifest(row: DraftFileRow): ManifestFile {
  return {
    path: row.path,
    key: row.key,
    size: row.size,
    sha256: row.sha256!,
    ...(row.blake3 && { blake3: row.blake3 }),
    ...(row.outboard_key && {
      outboard: { key: row.outboard_key, size: row.outboard_size ?? 0 },
    }),
    ...(row.format && { format: row.format }),
    ...(row.rows !== null && { rows: row.rows }),
    ...(row.schema && { schema: JSON.parse(row.schema) as Column[] }),
  };
}

export function toDraftFile(row: DraftFileRow): DraftFile {
  return {
    id: row.id,
    path: row.path,
    size: row.size,
    status: row.status,
    ...(row.error && { error: row.error }),
    ...(row.sha256 && { sha256: row.sha256 }),
    ...(row.blake3 && { blake3: row.blake3 }),
    ...(row.format && { format: row.format }),
    ...(row.rows !== null && { rows: row.rows }),
    ...(row.schema && { schema: JSON.parse(row.schema) as Column[] }),
    ...(!row.key.startsWith("igloo/v1/") && { key: row.key }),
  };
}
