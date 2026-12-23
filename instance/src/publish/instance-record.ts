/** The record that lets a client find this gate from the owner's handle. Always public. */
import { instanceRkey, NSID, type InstanceRecord, validateInstance } from "@igloo/lexicon";
import type { PdsCall } from "@igloo/spaces";
import { getAccount } from "../auth/accounts.ts";
import { ApiError } from "../errors.ts";
import type { Instance } from "../instance.ts";
import { publicRecords } from "./records.ts";

/** Write the record if this instance hasn't yet, or its address changed. */
export async function ensureInstanceRecord(inst: Instance, call: PdsCall, owner: string) {
  const account = await getAccount(inst.db, owner);
  const uri = publicRecords(call, owner).uri(NSID.instance, instanceRkey(inst.settings.publicUrl));
  if (account?.instance_uri !== uri) await saveInstanceRecord(inst, call, owner, {});
}

export async function saveInstanceRecord(
  inst: Instance,
  call: PdsCall,
  owner: string,
  profile: { name?: string; description?: string },
): Promise<void> {
  const url = inst.settings.publicUrl;
  const rkey = instanceRkey(url);
  const records = publicRecords(call, owner);
  const account = await getAccount(inst.db, owner);
  const found = await records.get(NSID.instance, rkey);
  // After a rebuild, the record knows more than the database.
  const current = validateInstance(found, rkey);
  const known: Partial<InstanceRecord> = current.ok ? current.value : {};
  const handle = await inst.identity.handleOf(owner);
  const description = profile.description ?? account?.instance_description ?? known.description;
  const record = {
    ...found,
    $type: NSID.instance,
    url,
    name:
      profile.name ||
      account?.instance_name ||
      known.name ||
      `${(handle ?? new URL(url).host).slice(0, 90)}'s data`,
    description: description || undefined,
    createdAt: known.createdAt ?? new Date().toISOString(),
  };
  const checked = validateInstance(record, rkey);
  if (!checked.ok) throw new ApiError(400, "InvalidRequest", checked.errors.join("; "));
  const uri = await records.put(NSID.instance, rkey, JSON.parse(JSON.stringify(record)) as object);
  if (account?.instance_uri && account.instance_uri !== uri) {
    // The instance moved: an old address in the owner's repo would send readers nowhere.
    await records.delete(NSID.instance, account.instance_uri.split("/").at(-1)!);
  }
  await inst.db
    .prepare(
      `UPDATE accounts SET instance_name = ?, instance_description = ?, instance_uri = ?,
         instance_created_at = ? WHERE did = ?`,
    )
    .bind(record.name, record.description ?? null, uri, record.createdAt, owner)
    .run();
}
