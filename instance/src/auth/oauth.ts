import { COLLECTIONS } from "@igloo/lexicon";
import {
  oauthClientFor,
  sealer,
  type FetchLike,
  type OAuthClient,
  type SqlDatabase,
} from "@igloo/platform";
import { SPACE_OWNER_SCOPE } from "@igloo/spaces";
import type { Settings } from "../settings.ts";

/**
 * What the instance asks an owner's PDS for: writing Igloo's own records, and
 * managing Igloo's own Spaces. Nothing else in the account.
 */
export const OAUTH_SCOPE = [
  "atproto",
  ...COLLECTIONS.map((collection) => `repo:${collection}`),
  SPACE_OWNER_SCOPE,
].join(" ");

export function oauthClient(
  db: SqlDatabase,
  settings: Settings,
  fetch: FetchLike,
): Promise<OAuthClient> {
  return oauthClientFor(db, settings.publicUrl, {
    scope: OAUTH_SCOPE,
    clientName: "Igloo",
    fetch,
    sealer: sealer(settings.secret),
    handleResolverUrl: settings.handleResolver,
    plcDirectoryUrl: settings.plcUrl,
  });
}
