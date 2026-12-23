import { P256Keypair } from "@atproto/crypto";
import { SPACE_TYPE } from "./nsid.ts";
import { publicCall, type RequestOptions, SpacesError } from "./xrpc.ts";

/** Error names that only a PDS with the Space methods gives. */
const SPACE_ERRORS = new Set(["SpaceNotFound", "SpaceDeleted", "AccountNotAuthorized"]);

/**
 * Whether a PDS has the Space methods, which private datasets need. It asks
 * about a Space that can't exist; a PDS that knows the method says so by name.
 *
 * No signing in is needed. Throws when the PDS can't be reached or is failing,
 * so that an outage isn't explained to someone as a missing feature.
 */
export async function supportsSpaces(
  pdsUrl: string,
  options: RequestOptions = {},
): Promise<boolean> {
  const key = await P256Keypair.create();
  const space = `at:space/did:plc:${"a".repeat(24)}/${SPACE_TYPE}/probe`;
  try {
    await publicCall(
      pdsUrl,
      "com.atproto.space.authorizeSpaceSync",
      { body: { space, credentialKey: key.did() } },
      options,
    );
    return false; // Nothing should say yes to this.
  } catch (error) {
    if (!(error instanceof SpacesError)) throw error;
    if (SPACE_ERRORS.has(error.error)) return true;
    const down = error.status === 429 || (error.status >= 500 && error.status !== 501);
    if (down) throw error;
    return false;
  }
}
