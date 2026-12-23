/** Who may upload, and how much. The limits are for accounts on a shared instance. */
import type { ObjectStore } from "@igloo/storage";
import { getAccount, type AccountRow } from "./auth/accounts.ts";
import { ApiError } from "./errors.ts";
import type { Instance } from "./instance.ts";
import { mayUpload } from "./storage.ts";
import { TERMS } from "./terms.ts";
import { mapLimit } from "./util.ts";

/** Every upload, publish and storage route starts here. */
export function requireUploads(inst: Instance, owner: string): void {
  if (!mayUpload(inst.settings, owner)) {
    throw new ApiError(
      403,
      "UploadsOff",
      "This instance doesn't take uploads. Run your own instance to publish.",
    );
  }
}

/** The owner's files, for writing. */
export async function writableStore(inst: Instance, owner: string): Promise<ObjectStore> {
  requireUploads(inst, owner);
  const store = await inst.storage.forOwner(owner);
  if (!store) throw new ApiError(409, "NoStorage", "This account has no storage here");
  if (store.connection.readOnly) {
    throw new ApiError(
      409,
      "ReadOnly",
      "This instance only reads its bucket. Put the files there yourself, then publish.",
    );
  }
  return store;
}

export function isLimited(inst: Instance, owner: string): boolean {
  return inst.settings.mode === "multi" && !inst.settings.adminDids.has(owner);
}

/** The terms as they are now, if this account accepted them. */
export function acceptedTerms({
  terms_version: version,
  terms_accepted_at: acceptedAt,
}: Pick<AccountRow, "terms_version" | "terms_accepted_at">) {
  return version === TERMS.version && acceptedAt ? { version, acceptedAt } : null;
}

/** Before publishing on a shared instance: the terms, and a licence. */
export async function requireTerms(
  inst: Instance,
  owner: string,
  license: string | undefined,
): Promise<{ version: string; acceptedAt: string } | undefined> {
  if (inst.settings.mode === "single") return undefined;
  const account = await getAccount(inst.db, owner);
  const accepted = account && acceptedTerms(account);
  if (!accepted) {
    throw new ApiError(403, "TermsNeeded", "Accept this instance's terms in the console first");
  }
  if (!license) throw new ApiError(400, "LicenseNeeded", "Choose a licence for this dataset");
  return accepted;
}

export async function usedBytes(inst: Instance, owner: string): Promise<number> {
  return (
    (await inst.db
      .prepare("SELECT coalesce(sum(size), 0) AS used FROM objects WHERE owner = ?")
      .bind(owner)
      .first<number>("used")) ?? 0
  );
}

/**
 * Count objects against an account's quota, from when a link to upload them is
 * given out. The same object counts once.
 */
export async function reserve(
  inst: Instance,
  store: ObjectStore,
  objects: { key: string; size: number }[],
): Promise<void> {
  const { owner } = store.connection;
  if (!isLimited(inst, owner)) return;
  const { quotaBytes, maxFileBytes } = inst.settings;
  if (objects.some(({ size }) => size > maxFileBytes)) {
    throw new ApiError(413, "FileTooLarge", `Files here can be at most ${maxFileBytes} bytes`);
  }
  await inst.locks.run(`quota ${owner}`, async () => {
    const add = async () => {
      const { results } = await inst.db
        .prepare("SELECT key, size FROM objects WHERE owner = ?")
        .bind(owner)
        .all<{ key: string; size: number }>();
      const sizes = new Map(results.map((r) => [r.key, r.size]));
      for (const { key, size } of objects) sizes.set(key, size);
      return [...sizes.values()].reduce((sum, size) => sum + size, 0);
    };
    if ((await add()) > quotaBytes) {
      await forgetAbandoned(inst, store);
      if ((await add()) > quotaBytes) {
        throw new ApiError(
          413,
          "QuotaExceeded",
          `This would go over the ${quotaBytes} bytes each account can store here`,
        );
      }
    }
    await inst.db.batch(
      objects.map(({ key, size }) =>
        inst.db
          .prepare(
            `INSERT INTO objects (owner, key, size, reserved_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (owner, key) DO UPDATE
             SET size = excluded.size, reserved_at = excluded.reserved_at`,
          )
          .bind(owner, key, size, Date.now()),
      ),
    );
  });
}

/** No upload link outlives this. */
export const UPLOAD_LINK_SECONDS = 24 * 60 * 60;

/**
 * Stop counting objects that were never uploaded. Only once their links have
 * ended: until then they still can be.
 */
async function forgetAbandoned(inst: Instance, store: ObjectStore): Promise<void> {
  const { owner } = store.connection;
  const { results } = await inst.db
    .prepare("SELECT key FROM objects WHERE owner = ? AND reserved_at < ?")
    .bind(owner, Date.now() - UPLOAD_LINK_SECONDS * 1000)
    .all<{ key: string }>();
  await mapLimit(results, 16, async ({ key }) => {
    if (!(await store.exists(key))) await release(inst, owner, key);
  });
}

/** An object was deleted, or moved to a key that is counted itself. */
export async function release(inst: Instance, owner: string, key: string): Promise<void> {
  await inst.db.prepare("DELETE FROM objects WHERE owner = ? AND key = ?").bind(owner, key).run();
}
