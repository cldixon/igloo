import { SPACE_TYPE } from "./nsid.ts";

const SLUG = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

/** The address of a private dataset's Space. Anyone can build it from the owner and the slug. */
export function spaceUri(ownerDid: string, slug: string): string {
  if (!ownerDid.startsWith("did:")) throw new TypeError(`Not a DID: ${ownerDid}`);
  if (!SLUG.test(slug)) throw new TypeError(`Not a dataset slug: ${slug}`);
  return `at:space/${ownerDid}/${SPACE_TYPE}/${slug}`;
}

/** The DID that owns a Space, from its address. */
export function spaceOwner(space: string): string {
  const did = /^at:space\/(did:[^/]+)\/[^/]+\/[^/]+$/.exec(space)?.[1];
  if (!did) throw new TypeError(`Not a Space address: ${space}`);
  return did;
}
