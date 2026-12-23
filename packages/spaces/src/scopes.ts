/**
 * The OAuth permissions the Space calls need. `transition:generic` gives no
 * access to Spaces, so these must be asked for by name.
 *
 * Both name their collections even though reading ignores them. Without a
 * collection, a PDS looks up the published lexicon of the Space type during
 * sign-in, and refuses the sign-in if there is none.
 */
import { DATASET_NSID, SPACE_TYPE, VERSION_NSID } from "./nsid.ts";

/** For the instance: everything in `owner.ts`, on the signed-in account's own Spaces only. */
export const SPACE_OWNER_SCOPE =
  `space:${SPACE_TYPE}?collection=${DATASET_NSID}&collection=${VERSION_NSID}` +
  `&manage=create&manage=update&manage=delete`;

/** For a reader's client: tokens and credentials for anyone's Igloo Spaces, and no writing. */
export const SPACE_READER_SCOPE = `space:${SPACE_TYPE}?authority=*&collection=${DATASET_NSID}&action=read`;
