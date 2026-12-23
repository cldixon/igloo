import { isDid, isSlug, spaceUri as formatSpaceUri } from "@igloo/lexicon";

/** The address of a private dataset's Space. Anyone can build it from the owner and the slug. */
export function spaceUri(ownerDid: string, slug: string): string {
  if (!isDid(ownerDid)) throw new TypeError(`Not a DID: ${ownerDid}`);
  if (!isSlug(slug)) throw new TypeError(`Not a dataset slug: ${slug}`);
  return formatSpaceUri(ownerDid, slug);
}

/** The DID that owns a Space, from its address. */
export function spaceOwner(space: string): string {
  const did = /^at:space\/(did:[^/]+)\/[^/]+\/[^/]+$/.exec(space)?.[1];
  if (!did) throw new TypeError(`Not a Space address: ${space}`);
  return did;
}
