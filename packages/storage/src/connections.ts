/**
 * A place an owner keeps files: one bucket, or one folder in one. Holds no
 * credentials, so it can be stored, logged and shown to its owner.
 */
export interface Connection {
  id: string;
  /** The DID whose files these are. Everything reached through it is theirs. */
  owner: string;
  bucket: string;
  /** How it is reached: S3's API unless this says it is a Worker's own R2 binding. */
  provider?: "r2";
  /** Folder inside the bucket that is the location root. Nothing outside it can be addressed. */
  prefix?: string;
  /** The provider's S3 endpoint; omit for AWS. */
  endpoint?: string;
  region: string;
  /** Put the bucket in the path instead of the host name, for providers that need it. */
  forcePathStyle?: boolean;
  /** Where the root can be read without signing, if it can. */
  publicUrl?: string;
  readOnly: boolean;
}

/** Finds connections. Every lookup names an owner or a connection; there is no default. */
export interface ConnectionResolver {
  forOwner(ownerDid: string): Promise<Connection | null>;
  get(connectionId: string): Promise<Connection | null>;
}

/** A resolver over a fixed list, one connection per owner. */
export function staticConnections(connections: Connection[]): ConnectionResolver {
  const byId = new Map(connections.map((c) => [c.id, c]));
  const byOwner = new Map(connections.map((c) => [c.owner, c]));
  if (byId.size !== connections.length || byOwner.size !== connections.length) {
    throw new Error("Each connection needs its own id and its own owner");
  }
  return {
    forOwner: async (ownerDid) => byOwner.get(ownerDid) ?? null,
    get: async (connectionId) => byId.get(connectionId) ?? null,
  };
}
