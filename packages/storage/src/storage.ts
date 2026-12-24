import type { Connection, ConnectionResolver } from "./connections.ts";
import type { ObjectLister, ObjectReader, ObjectStore, OpenedConnection } from "./objects.ts";

/** All the gate is given: reading, by owner. */
export interface ReaderSource {
  /** Null when this server holds nothing for that owner. */
  forOwner(ownerDid: string): Promise<ObjectReader | null>;
}

export interface Storage {
  readonly connections: ConnectionResolver;
  /** Pass this, not the Storage, to code that must not write or list. */
  readonly readers: ReaderSource;
  /** An owner's files; null when they have no connection here. */
  forOwner(ownerDid: string): Promise<ObjectStore | null>;
  /** The files behind one connection, for callers that already hold it. */
  open(connection: Connection): Promise<ObjectStore>;
  /** Listing, for the owner's own console pages. */
  listerForOwner(ownerDid: string): Promise<ObjectLister | null>;
}

/** Reaches the files behind a connection: `s3Opener` or `r2Opener`. */
export type ConnectionOpener = (connection: Connection) => Promise<OpenedConnection>;

/** Joins the two lookups: which connection, and how to open it. */
export function createStorage(connections: ConnectionResolver, opener: ConnectionOpener): Storage {
  type Opened = OpenedConnection;
  const opened = new Map<string, { settings: string; value: Promise<Opened> }>();

  function open(connection: Connection): Promise<Opened> {
    const settings = JSON.stringify(connection, Object.keys(connection).sort());
    const known = opened.get(connection.id);
    if (known?.settings === settings) return known.value;
    const value = opener(connection);
    const entry = { settings, value };
    opened.set(connection.id, entry);
    value.catch(() => {
      if (opened.get(connection.id) === entry) opened.delete(connection.id);
    });
    return value;
  }

  async function openForOwner(ownerDid: string): Promise<Opened | null> {
    const connection = await connections.forOwner(ownerDid);
    if (!connection) return null;
    // Never trust a resolver's mistake with someone else's files.
    if (connection.owner !== ownerDid) {
      throw new Error("The connection found belongs to another owner");
    }
    return open(connection);
  }

  return {
    connections,
    readers: Object.freeze({
      forOwner: async (ownerDid: string) => (await openForOwner(ownerDid))?.reader ?? null,
    }),
    forOwner: async (ownerDid) => (await openForOwner(ownerDid))?.store ?? null,
    open: async (connection) => (await open(connection)).store,
    listerForOwner: async (ownerDid) => (await openForOwner(ownerDid))?.lister ?? null,
  };
}

/** The id of the only connection on a single-owner instance. */
export const SINGLE_CONNECTION_ID = "default";
