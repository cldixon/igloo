/** Share links: a private dataset, or one of its files, for whoever has the link until it expires. */
import type { createShare, Share } from "@igloo/api";
import { generateToken, hashToken, type SqlDatabase } from "@igloo/platform";
import type { z } from "zod";
import { touch } from "./auth/tokens.ts";
import type { DatasetRow } from "./datasets.ts";
import { present } from "./util.ts";

type Row = {
  id: string;
  dataset_id: number;
  name: string | null;
  path: string | null;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

const toShare = (row: Row): Share =>
  present({
    id: row.id,
    name: row.name,
    path: row.path,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
  }) as Share;

export async function makeShare(
  db: SqlDatabase,
  dataset: DatasetRow,
  { name, path, days }: z.output<typeof createShare>,
): Promise<{ share: Share; secret: string }> {
  const secret = `igs_${generateToken()}`;
  const now = Date.now();
  const row: Row = {
    id: `sh_${generateToken(9)}`,
    dataset_id: dataset.id,
    name: name || null,
    path: path ?? null,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + days * DAY_MS).toISOString(),
    last_used_at: null,
  };
  await db
    .prepare(
      `INSERT INTO shares (id, dataset_id, name, path, created_at, expires_at, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.dataset_id,
      row.name,
      row.path,
      row.created_at,
      row.expires_at,
      hashToken(secret),
    )
    .run();
  return { share: toShare(row), secret };
}

/** Those that still work. */
export async function listShares(db: SqlDatabase, dataset: DatasetRow): Promise<Share[]> {
  const { results } = await db
    .prepare(
      "SELECT * FROM shares WHERE dataset_id = ? AND expires_at > ? ORDER BY created_at DESC",
    )
    .bind(dataset.id, new Date().toISOString())
    .all<Row>();
  return results.map(toShare);
}

/** The dataset a share is of, to decide whether someone may revoke it. */
export const datasetOfShare = (db: SqlDatabase, id: string) =>
  db
    .prepare("SELECT d.* FROM datasets d JOIN shares s ON s.dataset_id = d.id WHERE s.id = ?")
    .bind(id)
    .first<DatasetRow>();

export async function revokeShare(db: SqlDatabase, id: string): Promise<void> {
  await db.prepare("DELETE FROM shares WHERE id = ?").bind(id).run();
}

export async function openShare(
  db: SqlDatabase,
  secret: string,
): Promise<{ dataset: DatasetRow; path?: string } | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare("SELECT * FROM shares WHERE hash = ? AND expires_at > ?")
    .bind(hashToken(secret), now)
    .first<Row>();
  if (!row) return null;
  const dataset = await db
    .prepare("SELECT * FROM datasets WHERE id = ?")
    .bind(row.dataset_id)
    .first<DatasetRow>();
  if (!dataset) return null;
  await touch(db, "shares", row, now);
  return { dataset, ...(row.path !== null && { path: row.path }) };
}
