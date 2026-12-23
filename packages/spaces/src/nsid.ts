import { NAMESPACE } from "@igloo/lexicon";

// TODO: use NSID.dataset and NSID.version from @igloo/lexicon once they are merged there.
export const DATASET_NSID = `${NAMESPACE}.dataset`;
export const VERSION_NSID = `${NAMESPACE}.version`;

/** The type of the Space that holds one private dataset. The same name as the record. */
export const SPACE_TYPE = DATASET_NSID;
