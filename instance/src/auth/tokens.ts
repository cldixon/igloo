/**
 * Publishing tokens, for tools and CI. Shown once, stored only as a sha256, and
 * limited to some datasets and actions.
 */
import { generateToken, hashToken, type SqlDatabase } from "@igloo/platform";
import type { TokenAction } from "@igloo/lexicon/api";
import type { Token } from "../shared/types.ts";

export const TOKEN_PREFIX = "igloo_pat_";

type Row = {
  id: string;
  owner: string;
  name: string;
  prefix: string;
  datasets: string;
  actions: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
};

/** A valid token and whose it is. */
export type TokenGrant = Token & { owner: string };

const toGrant = (row: Row): TokenGrant => ({
  id: row.id,
  owner: row.owner,
  name: row.name,
  prefix: row.prefix,
  datasets: JSON.parse(row.datasets) as string[],
  actions: JSON.parse(row.actions) as TokenAction[],
  createdAt: row.created_at,
  ...(row.expires_at && { expiresAt: row.expires_at }),
  ...(row.last_used_at && { lastUsedAt: row.last_used_at }),
});

const withoutOwner = ({ owner: _, ...token }: TokenGrant): Token => token;

export async function createToken(
  db: SqlDatabase,
  owner: string,
  input: { name: string; datasets: string[]; actions: TokenAction[]; expiresAt?: string },
): Promise<{ secret: string; token: Token }> {
  const secret = `${TOKEN_PREFIX}${generateToken(32)}`;
  const row: Row = {
    id: crypto.randomUUID(),
    owner,
    name: input.name,
    prefix: secret.slice(0, TOKEN_PREFIX.length + 6),
    datasets: JSON.stringify(input.datasets),
    actions: JSON.stringify(input.actions),
    created_at: new Date().toISOString(),
    expires_at: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
    last_used_at: null,
  };
  await db
    .prepare(
      `INSERT INTO tokens (id, owner, name, token_hash, prefix, datasets, actions, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      owner,
      row.name,
      await hashToken(secret),
      row.prefix,
      row.datasets,
      row.actions,
      row.created_at,
      row.expires_at,
    )
    .run();
  return { secret, token: withoutOwner(toGrant(row)) };
}

export async function listTokens(db: SqlDatabase, owner: string): Promise<Token[]> {
  const { results } = await db
    .prepare("SELECT * FROM tokens WHERE owner = ? ORDER BY created_at DESC")
    .bind(owner)
    .all<Row>();
  return results.map((row) => withoutOwner(toGrant(row)));
}

export async function revokeToken(db: SqlDatabase, owner: string, id: string): Promise<boolean> {
  const { meta } = await db
    .prepare("DELETE FROM tokens WHERE owner = ? AND id = ?")
    .bind(owner, id)
    .run();
  return meta.changes > 0;
}

/** The token in an Authorization header, if it is one of ours and still good. */
export async function verifyToken(
  db: SqlDatabase,
  authorization: string | undefined,
): Promise<TokenGrant | null> {
  const secret = /^Bearer\s+(igloo_pat_[\w-]+)$/i.exec(authorization?.trim() ?? "")?.[1];
  if (!secret) return null;
  const now = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT t.* FROM tokens t JOIN accounts a ON a.did = t.owner AND a.hidden = 0
       WHERE t.token_hash = ? AND (t.expires_at IS NULL OR t.expires_at > ?)`,
    )
    .bind(await hashToken(secret), now)
    .first<Row>();
  if (!row) return null;
  // To the minute is enough, and spares a write on every request of an upload.
  if (!row.last_used_at || Date.parse(now) - Date.parse(row.last_used_at) > 60_000) {
    await db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(now, row.id).run();
  }
  return toGrant(row);
}
