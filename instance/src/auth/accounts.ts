/** Who has an account here: the one owner, or in multi mode anyone who signed in. */
import { getSetting, initSetting, type SqlDatabase, type SqlStatement } from "@igloo/platform";

export type AccountRow = {
  did: string;
  handle: string | null;
  handle_checked_at: number;
  created_at: string;
  hidden: number;
  terms_accepted_at: string | null;
  terms_version: string | null;
  instance_name: string | null;
  instance_description: string | null;
  instance_uri: string | null;
  instance_created_at: string | null;
};

const OWNER_DID = "owner_did";

/** The owner of a single-mode instance. Null until it is claimed. */
export function getOwner(db: SqlDatabase): Promise<string | null> {
  return getSetting(db, OWNER_DID);
}

/** Make `did` the owner if there is none. Answers with the owner, who may be someone faster. */
export async function claim(db: SqlDatabase, did: string): Promise<string> {
  const owner = await initSetting(db, OWNER_DID, did);
  if (owner === did) await addAccount(db, did).run();
  return owner;
}

export function addAccount(db: SqlDatabase, did: string): SqlStatement {
  return db
    .prepare("INSERT OR IGNORE INTO accounts (did, created_at) VALUES (?, ?)")
    .bind(did, new Date().toISOString());
}

export function getAccount(db: SqlDatabase, did: string): Promise<AccountRow | null> {
  return db.prepare("SELECT * FROM accounts WHERE did = ?").bind(did).first<AccountRow>();
}
