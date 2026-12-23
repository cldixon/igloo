/**
 * The igloo lexicon's names, shared by the instance and the main site.
 *
 * `dev.cldixon.igloo` stands in until the final namespace is chosen. NAMESPACE
 * is the only place it is spelled in TypeScript (the Lexicon JSON files repeat
 * it, and a test keeps them in step).
 */
export const NAMESPACE = "dev.cldixon.igloo";

export const NSID = {
  /** Record describing a dataset and where its files are. rkey = the dataset slug. */
  dataset: `${NAMESPACE}.dataset`,
  /** Record of one published version of a dataset. rkey = `<slug>:<number>`. */
  version: `${NAMESPACE}.version`,
  /** Record naming and describing an instance. rkey = the instance's host. */
  instance: `${NAMESPACE}.instance`,
  /** XRPC method an instance calls on the main site after publishing. */
  notifyRecord: `${NAMESPACE}.notifyRecord`,
  /** @deprecated Retired: replaced by `dataset` and `version`. */
  dataDir: `${NAMESPACE}.dataDir`,
} as const;

/** Record collections the main site subscribes to on Jetstream. */
export const COLLECTIONS = [NSID.dataset, NSID.version, NSID.instance] as const;

/** The AT Protocol Space type holding a private dataset's records. */
export const SPACE_TYPE = NSID.dataset;
