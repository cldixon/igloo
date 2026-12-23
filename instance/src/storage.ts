import {
  createStorage,
  defaultCredentials,
  type Connection,
  type CredentialSource,
  type Storage,
} from "@igloo/storage";
import type { Settings } from "./settings.ts";

/** Whether this account may upload and publish here. The one place that says so. */
export function mayUpload(settings: Settings, did: string): boolean {
  return settings.mode === "single" || settings.uploads || settings.adminDids.has(did);
}

/**
 * The owner's connection: the whole configured root in single mode, a folder of
 * their own in it (`owners/<did>/`) in multi mode. While uploads are off, an
 * account's connection is read-only, so storage itself refuses to write even
 * if a route forgot to.
 */
export function connectionFor(settings: Settings, owner: string): Connection {
  const { bucket } = settings;
  if (settings.mode === "single") return { ...bucket, id: "default", owner };
  return {
    ...bucket,
    id: owner,
    owner,
    prefix: [bucket.prefix, "owners", owner].filter(Boolean).join("/"),
    publicUrl: bucket.publicUrl && `${bucket.publicUrl}/owners/${encodeURIComponent(owner)}`,
    readOnly: bucket.readOnly || !mayUpload(settings, owner),
  };
}

/** `isOwner` says whether a DID has an account here; nobody else has a connection. */
export function instanceStorage(
  settings: Settings,
  isOwner: (did: string) => Promise<boolean>,
): Storage {
  const { credentials } = settings;
  const source: CredentialSource = credentials
    ? { forConnection: async () => async () => credentials }
    : defaultCredentials();
  return createStorage(
    {
      forOwner: async (did) => ((await isOwner(did)) ? connectionFor(settings, did) : null),
      get: async (id) => {
        // Connections are only ever looked up by owner here.
        const did = settings.mode === "multi" ? id : null;
        return did && (await isOwner(did)) ? connectionFor(settings, did) : null;
      },
    },
    source,
  );
}
