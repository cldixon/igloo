/**
 * Everything the public can see, read in one place.
 *
 * Pages, the JSON API and MCP all answer from this class, and it reads only
 * the `visible_*` views, which leave out publishers nobody approved, blocked
 * ones and hidden datasets. queries.test.ts checks both.
 */
import {
  parseAuthority,
  pinnedName,
  type DatasetRecord,
  type InstanceRecord,
  type VersionRecord,
} from "@igloo/lexicon";
import type {
  DatasetResponse,
  DatasetSummary,
  OwnerResponse,
  SearchQuery,
} from "@igloo/lexicon/api";
import type { SqlDatabase } from "@igloo/platform";

export const DEFAULT_LIMIT = 20;
/** Text matches are ranked, so they page by position; nobody reads past this many. */
const MAX_OFFSET = 1000;
/** Versions listed for one dataset, newest first. */
export const MAX_LISTED_VERSIONS = 100;

export class BadCursorError extends Error {
  override readonly name = "BadCursorError";
}

export type PublicOwner = OwnerResponse["owner"];
export type PublicInstance = {
  did: string;
  handle: string | null;
  url: string;
  name: string;
  description: string | null;
};
export type SearchPage = { datasets: DatasetSummary[]; cursor?: string };

type DatasetRow = {
  id: number;
  did: string;
  handle: string | null;
  slug: string;
  record: string;
  sort_at: number;
  version: string | null;
};
type Cursor = { t: number; id: number } | { o: number };

/** A dataset with the version record it calls its latest, once that is indexed. */
const SELECT = `SELECT d.id, d.did, d.handle, d.slug, d.record, d.sort_at, v.record AS version
  FROM visible_datasets d
  LEFT JOIN visible_versions v ON v.dataset_id = d.id
    AND v.version = d.latest_version AND v.manifest = d.latest_manifest`;

export class Queries {
  constructor(private readonly db: SqlDatabase) {}

  /** Search, or with nothing to search for, the newest datasets first. */
  async search(query: SearchQuery): Promise<SearchPage> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const where: string[] = [];
    const values: unknown[] = [];
    const add = (sql: string, ...bound: unknown[]) => {
      where.push(sql);
      values.push(...bound);
    };

    const text = query.q?.trim() ? matchExpression(query.q) : null;
    if (query.q?.trim() && !text) return { datasets: [] };
    if (text) add("dataset_text MATCH ?", text);
    if (query.column || query.type) {
      const parts = ["c.dataset_id = d.id"];
      const bound: unknown[] = [];
      if (query.column) {
        parts.push("c.name = ?");
        bound.push(query.column.trim());
      }
      if (query.type) {
        // DECIMAL finds DECIMAL(18,3).
        const type = query.type.trim().toUpperCase();
        parts.push("(c.type = ? OR substr(upper(c.type), 1, ?) = ?)");
        bound.push(type, type.length + 1, `${type}(`);
      }
      add(`EXISTS (SELECT 1 FROM dataset_columns c WHERE ${parts.join(" AND ")})`, ...bound);
    }
    if (query.format) {
      add(
        "EXISTS (SELECT 1 FROM dataset_formats f WHERE f.dataset_id = d.id AND f.format = ?)",
        query.format,
      );
    }
    if (query.tag) {
      add(
        "EXISTS (SELECT 1 FROM dataset_tags t WHERE t.dataset_id = d.id AND t.tag = ?)",
        query.tag,
      );
    }
    if (query.owner) {
      add(query.owner.startsWith("did:") ? "d.did = ?" : "d.handle = ?", query.owner);
    }

    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    let order: string;
    let offset = 0;
    if (text) {
      if (cursor && !("o" in cursor)) throw new BadCursorError("That cursor is for another search");
      offset = cursor?.o ?? 0;
      if (offset > MAX_OFFSET) return { datasets: [] };
      // A match in the name or title counts for more than one in the README.
      order = "bm25(dataset_text, 10, 8, 4, 4, 3, 1), d.id DESC";
    } else {
      if (cursor) {
        if (!("t" in cursor)) throw new BadCursorError("That cursor is for another search");
        add("(d.sort_at, d.id) < (?, ?)", cursor.t, cursor.id);
      }
      order = "d.sort_at DESC, d.id DESC";
    }
    const { results } = await this.db
      .prepare(
        `${SELECT} ${text ? "JOIN dataset_text ON dataset_text.rowid = d.id" : ""}
         ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY ${order} LIMIT ? OFFSET ?`,
      )
      .bind(...values, limit + 1, offset)
      .all<DatasetRow>();
    const page = results.slice(0, limit);
    const last = page.at(-1);
    return {
      datasets: page.map(summary),
      ...(results.length > limit && last
        ? {
            cursor: encodeCursor(text ? { o: offset + limit } : { t: last.sort_at, id: last.id }),
          }
        : {}),
    };
  }

  async dataset(authority: string, slug: string): Promise<DatasetResponse | null> {
    const owner = await this.owner(authority);
    if (!owner) return null;
    const row = await this.db
      .prepare(`${SELECT} WHERE d.did = ? AND d.slug = ?`)
      .bind(owner.did, slug)
      .first<DatasetRow>();
    if (!row) return null;
    const { results: versions } = await this.db
      .prepare(
        `SELECT record FROM visible_versions WHERE dataset_id = ?
         ORDER BY version DESC LIMIT ${MAX_LISTED_VERSIONS}`,
      )
      .bind(row.id)
      .all<{ record: string }>();
    return {
      dataset: summary(row),
      record: JSON.parse(row.record) as DatasetRecord,
      versions: versions.map((v) => JSON.parse(v.record) as VersionRecord),
    };
  }

  async owner(authority: string): Promise<PublicOwner | null> {
    const id = parseAuthority(authority);
    if (!id) return null;
    const row = await this.db
      .prepare(
        `SELECT did, handle, display_name, avatar FROM visible_owners
         WHERE ${id.startsWith("did:") ? "did" : "handle"} = ?`,
      )
      .bind(id)
      .first<{
        did: string;
        handle: string | null;
        display_name: string | null;
        avatar: string | null;
      }>();
    if (!row) return null;
    return {
      did: row.did,
      ...(row.handle ? { handle: row.handle } : {}),
      ...(row.display_name ? { displayName: row.display_name } : {}),
      ...(row.avatar ? { avatar: row.avatar } : {}),
    };
  }

  async ownerDatasets(did: string): Promise<DatasetSummary[]> {
    const { results } = await this.db
      .prepare(`${SELECT} WHERE d.did = ? ORDER BY d.sort_at DESC, d.id DESC`)
      .bind(did)
      .all<DatasetRow>();
    return results.map(summary);
  }

  async instances(did?: string): Promise<PublicInstance[]> {
    const { results } = await this.db
      .prepare(
        `SELECT did, handle, record FROM visible_instances ${did ? "WHERE did = ?" : ""}
         ORDER BY indexed_at DESC, host LIMIT 500`,
      )
      .bind(...(did ? [did] : []))
      .all<{ did: string; handle: string | null; record: string }>();
    return results.map((row) => {
      const record = JSON.parse(row.record) as InstanceRecord;
      return {
        did: row.did,
        handle: row.handle,
        url: record.url,
        name: record.name,
        description: record.description ?? null,
      };
    });
  }

  /** The most used tags, for browsing. */
  async tags(limit = 20): Promise<{ tag: string; datasets: number }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT t.tag, count(*) AS datasets FROM dataset_tags t
         JOIN visible_datasets d ON d.id = t.dataset_id
         GROUP BY t.tag ORDER BY datasets DESC, t.tag LIMIT ?`,
      )
      .bind(limit)
      .all<{ tag: string; datasets: number }>();
    return results;
  }
}

function summary(row: DatasetRow): DatasetSummary {
  const record = JSON.parse(row.record) as DatasetRecord;
  const version = row.version ? (JSON.parse(row.version) as VersionRecord) : null;
  const { title, description, license, tags, latest } = record;
  return {
    name: `${row.handle ?? row.did}/${row.slug}`,
    did: row.did,
    ...(row.handle ? { handle: row.handle } : {}),
    slug: row.slug,
    ...(latest ? { pinned: pinnedName(row.did, row.slug, latest.manifest.sha256) } : {}),
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(license === undefined ? {} : { license }),
    ...(tags === undefined ? {} : { tags }),
    ...(version
      ? {
          latest: {
            version: version.version,
            files: version.files,
            bytes: version.bytes,
            ...(version.rows === undefined ? {} : { rows: version.rows }),
            ...(version.formats === undefined ? {} : { formats: version.formats }),
            ...(version.columns === undefined ? {} : { columns: version.columns }),
            createdAt: version.createdAt,
          },
        }
      : {}),
    locations: record.locations,
    updatedAt: record.updatedAt ?? record.createdAt,
  };
}

/** Every word must match; the last may be half typed. Quoting keeps FTS5's own syntax out. */
export function matchExpression(q: string): string | null {
  const words = q
    .slice(0, 300)
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
    .slice(0, 12)
    .map((word) => `"${word.replace(/"/g, "").replace(/\0/g, "")}"`);
  return words.length > 0 ? `${words.join(" ")}*` : null;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(cursor: string): Cursor {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<
      string,
      unknown
    >;
    const { t, id, o } = value;
    if (Number.isSafeInteger(o) && (o as number) >= 0) return { o: o as number };
    if (Number.isSafeInteger(t) && Number.isSafeInteger(id)) {
      return { t: t as number, id: id as number };
    }
  } catch {
    // Falls through.
  }
  throw new BadCursorError("Not a cursor from this site");
}
