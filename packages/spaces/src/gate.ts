/** How a gate checks that someone may read a private dataset. */
import { P256Keypair } from "@atproto/crypto";
import { parseSpaceToken, spaceHostAud } from "@atproto/space";
import { spaceOwner } from "./uri.ts";
import { publicCall, type RequestOptions, SpacesError } from "./xrpc.ts";

/**
 * Why permission was refused. For the gate's own log: the caller gets one
 * identical answer for all of these.
 *
 * - `BadToken`: not shaped like a one-time token, so nothing was sent anywhere
 * - `WrongSpace`: a token for something else, or a Space of another owner
 * - `Refused`: the owner's PDS said no (`code` is its error name)
 * - `Unavailable`: the owner's PDS could not be asked, or its answer made no sense
 */
export type RefusalReason = "BadToken" | "WrongSpace" | "Refused" | "Unavailable";

export type DelegationResult =
  { ok: true; reader: string } | { ok: false; reason: RefusalReason; code?: string };

/** A real token is under 1 KB. A did:web reader with a long name needs a little more. */
const MAX_TOKEN_CHARS = 4096;
const TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const DID = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2048}$/;

/**
 * Ask the owner's PDS whether the holder of a one-time token may read a Space
 * now. The answer isn't cached anywhere, so removing a member applies to the
 * next request.
 *
 * The token is used up by asking, whatever the answer. Refusals, bad input and
 * unreachable servers all come back as `ok: false`; it never throws for them,
 * and never puts the token in its result.
 *
 * `ownerDid` and `ownerPds` must come from the gate's own connection and from
 * resolving that DID, never from the request.
 */
export async function checkDelegation(
  request: {
    ownerDid: string;
    ownerPds: string;
    space: string;
    delegationToken: unknown;
  } & RequestOptions,
): Promise<DelegationResult> {
  const { ownerDid, ownerPds, space, delegationToken } = request;

  if (!isOwnedBy(space, ownerDid)) return { ok: false, reason: "WrongSpace" };
  const claims = readClaims(delegationToken);
  if (!claims) return { ok: false, reason: "BadToken" };
  // The PDS checks these too. Checking first keeps a token meant for someone
  // else from being sent to this owner's PDS.
  if (
    claims.space !== space ||
    claims.audience !== spaceHostAud(ownerDid as `did:${string}:${string}`)
  ) {
    return { ok: false, reason: "WrongSpace" };
  }

  try {
    const key = await P256Keypair.create();
    const { body } = await publicCall(
      ownerPds,
      "com.atproto.space.authorizeSpaceSync",
      { body: { space, credentialKey: key.did(), delegationToken } },
      request,
    );
    // The PDS verified the token, so its issuer is the reader. The credential is
    // checked only to know that this was a real yes, then dropped with its key.
    const { credential } = (body ?? {}) as { credential?: unknown };
    const { payload } = parseSpaceToken("credential", String(credential));
    if (payload.iss !== ownerDid || payload.sub !== space || payload.cnf.kid !== key.did()) {
      return { ok: false, reason: "Unavailable", code: "InvalidResponse" };
    }
    return { ok: true, reader: claims.reader };
  } catch (error) {
    if (!(error instanceof SpacesError)) return { ok: false, reason: "Unavailable" };
    const refused = error.status >= 400 && error.status < 500 && error.status !== 429;
    return { ok: false, reason: refused ? "Refused" : "Unavailable", code: error.error };
  }
}

function isOwnedBy(space: string, ownerDid: string): boolean {
  try {
    return spaceOwner(space) === ownerDid;
  } catch {
    return false;
  }
}

/** What a token claims, before anyone has checked its signature. */
function readClaims(token: unknown) {
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS || !TOKEN.test(token))
    return null;
  try {
    const { payload } = parseSpaceToken("delegation", token);
    const { iss, sub, aud } = payload as Record<string, unknown>;
    if (typeof iss !== "string" || !DID.test(iss)) return null;
    return { reader: iss, space: sub, audience: aud };
  } catch {
    return null;
  }
}
