/**
 * What a reader does: get a one-time token for a gate, or a credential that
 * reads a Space's records from the owner's PDS.
 */
import { P256Keypair } from "@atproto/crypto";
import { cidForLex } from "@atproto/lex-cbor";
import { parseCid } from "@atproto/lex-data";
import { jsonToLex, type JsonValue } from "@atproto/lex-json";
import {
  createSpaceSigHeaders,
  encapsulate,
  formatMacRequest,
  parseSpaceToken,
  RECORD_MAC_PROFILE,
  verifyRecordMac,
} from "@atproto/space";
import type { SpaceRecord } from "./owner.ts";
import { spaceOwner } from "./uri.ts";
import { type PdsCall, publicCall, type RequestOptions, SpacesError } from "./xrpc.ts";

type Did = `did:${string}:${string}`;

/**
 * A token, from the reader's own PDS, that asks for access to a Space. It works
 * once and for 60 seconds. The PDS gives one for any Space, whether or not the
 * reader is a member or the Space exists: having one proves nothing yet.
 */
export async function getDelegationToken(call: PdsCall, space: string): Promise<string> {
  const { token } = (await call("com.atproto.space.getDelegationToken", {
    query: { space },
  })) as { token: string };
  return token;
}

/** Permission to read a Space's records, usable until it expires even after removal. */
export type SpaceCredential = {
  space: string;
  token: string;
  /** Every use must be signed with this key. */
  key: P256Keypair;
  expiresAt: Date;
};

/** Exchange a one-time token for a credential at the owner's PDS. Throws `SpaceNotFound` if refused. */
export async function getSpaceCredential(
  request: { call: PdsCall; space: string; ownerPds: string } & RequestOptions,
): Promise<SpaceCredential> {
  const { call, space, ownerPds } = request;
  const key = await P256Keypair.create();
  const delegationToken = await getDelegationToken(call, space);
  const { body } = await publicCall(
    ownerPds,
    "com.atproto.space.authorizeSpaceSync",
    { body: { space, credentialKey: key.did(), delegationToken } },
    request,
  );
  const { credential: token } = body as { credential: string };
  const { exp } = parseSpaceToken("credential", token).payload;
  return { space, token, key, expiresAt: new Date(exp * 1000) };
}

/**
 * Read one of the owner's records with a credential, and check that it is what
 * the owner's PDS holds: the answer carries a code made with the owner's
 * `#atproto_kem` key over the record's address and hash.
 *
 * `ownerKemKey` is that key from the owner's DID document (see `kemKeyOf`).
 */
export async function readSpaceRecordAsMember(
  request: {
    credential: SpaceCredential;
    ownerPds: string;
    ownerKemKey: string;
    collection: string;
    rkey: string;
  } & RequestOptions,
): Promise<SpaceRecord> {
  const { credential, ownerPds, ownerKemKey, collection, rkey } = request;
  const { space } = credential;
  const repo = spaceOwner(space) as Did;
  const encapsulation = await encapsulate(ownerKemKey as Did);
  const signed = await createSpaceSigHeaders({
    authorization: `Atproto-Space-Credential ${credential.token}`,
    audience: repo,
    keypair: credential.key,
  });
  const { body, headers } = await publicCall(
    ownerPds,
    "com.atproto.space.getRecord",
    {
      query: { space, repo, collection, rkey },
      headers: {
        ...signed.headers,
        "accept-signature": formatMacRequest(RECORD_MAC_PROFILE, encapsulation.keyShare),
      },
    },
    request,
  );
  const { uri, cid, value } = body as { uri: string } & SpaceRecord;
  const parsed = parseCid(cid, { flavor: "cbor" });
  const expected = `${space}/${repo}/${collection}/${rkey}`;
  if (uri !== expected || !parsed.equals(await cidForLex(jsonToLex(value as JsonValue)))) {
    throw new SpacesError(0, "InvalidResponse", `The answer for ${expected} is a different record`);
  }
  verifyRecordMac(uri as Parameters<typeof verifyRecordMac>[0], parsed, {
    ...encapsulation,
    headers,
  });
  return { collection, rkey, cid, value };
}

/** The key a DID document lists for checking Space records, if it has one. */
export function kemKeyOf(document: {
  verificationMethod?: { id: string; publicKeyMultibase?: string }[];
}): string | undefined {
  const key = document.verificationMethod?.find(({ id }) => id.endsWith("#atproto_kem"));
  return key?.publicKeyMultibase && `did:key:${key.publicKeyMultibase}`;
}
