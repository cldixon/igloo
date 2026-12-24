/** Tokens for tools: shown once, and kept only as a hash. */
import type { CreatedToken, createToken, Scope, Token } from "@igloo/api";
import { generateToken, hashToken, type SqlDatabase } from "@igloo/platform";
import type { z } from "zod";
import { invalid } from "../errors.ts";
import { present, some } from "../util.ts";

type Row = {
  id: string;
  hash: string;
  hint: string;
  name: string;
  scope: Scope;
  all_datasets: number;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  /** The slugs of a limited token's datasets, as a JSON list. */
  slugs: string;
};

const SELECT = `SELECT t.*, (
    SELECT json_group_array(d.slug) FROM token_datasets td JOIN datasets d ON d.id = td.dataset_id
    WHERE td.token_id = t.id
  ) AS slugs FROM tokens t`;

const toToken = (row: Row): Token =>
  present({
    id: row.id,
    name: row.name,
    hint: row.hint,
    scope: row.scope,
    datasets: row.all_datasets ? ["*"] : (JSON.parse(row.slugs) as string[]).sort(),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
  }) as Token;

export async function makeToken(
  db: SqlDatabase,
  { name, scope, datasets, expiresAt }: z.output<typeof createToken>,
): Promise<CreatedToken> {
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    throw invalid("expiresAt: That time has passed.");
  }
  const all = datasets[0] === "*";
  const wanted = all ? [] : [...new Set(datasets)];
  const { results } = await db
    .prepare("SELECT id, slug FROM datasets WHERE slug IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(wanted))
    .all<{ id: number; slug: string }>();
  const missing = wanted.filter((slug) => !results.some((d) => d.slug === slug));
  if (missing.length > 0) throw invalid(`datasets: There is no ${some(missing)}.`);

  const secret = `igloo_${generateToken()}`;
  const id = `tok_${generateToken(9)}`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO tokens (id, hash, hint, name, scope, all_datasets, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        hashToken(secret),
        secret.slice(0, 12),
        name,
        scope,
        all,
        new Date().toISOString(),
        expiresAt ? new Date(expiresAt).toISOString() : null,
      ),
    ...results.map((d) =>
      db.prepare("INSERT INTO token_datasets (token_id, dataset_id) VALUES (?, ?)").bind(id, d.id),
    ),
  ]);
  const row = await db.prepare(`${SELECT} WHERE t.id = ?`).bind(id).first<Row>();
  return { token: toToken(row!), secret };
}

export async function listTokens(db: SqlDatabase): Promise<Token[]> {
  const { results } = await db.prepare(`${SELECT} ORDER BY t.created_at DESC, t.id`).all<Row>();
  return results.map(toToken);
}

export async function revokeToken(db: SqlDatabase, id: string): Promise<boolean> {
  const { meta } = await db.prepare("DELETE FROM tokens WHERE id = ?").bind(id).run();
  return meta.changes > 0;
}

/** The token a secret belongs to, while it is good. */
export async function verifyToken(db: SqlDatabase, secret: string): Promise<Token | null> {
  const now = new Date().toISOString();
  const row = await db
    .prepare(`${SELECT} WHERE t.hash = ? AND (t.expires_at IS NULL OR t.expires_at > ?)`)
    .bind(hashToken(secret), now)
    .first<Row>();
  if (!row) return null;
  await touch(db, "tokens", row, now);
  return toToken(row);
}

/** Note that something was used. To the minute is enough, and spares a write on every request. */
export async function touch(
  db: SqlDatabase,
  table: "tokens" | "shares",
  row: { id: string; last_used_at: string | null },
  now: string,
): Promise<void> {
  if (row.last_used_at && Date.parse(now) - Date.parse(row.last_used_at) < 60_000) return;
  await db.prepare(`UPDATE ${table} SET last_used_at = ? WHERE id = ?`).bind(now, row.id).run();
}
