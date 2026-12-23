import { staticConnections, type Connection, type ConnectionResolver } from "./connections.ts";
import { defaultCredentials, staticCredentials, type CredentialSource } from "./credentials.ts";
import { openConnection, type ObjectLister, type ObjectReader, type ObjectStore } from "./store.ts";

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

/** Joins the two lookups: which connection, and which credential. */
export function createStorage(
  connections: ConnectionResolver,
  credentials: CredentialSource,
): Storage {
  type Opened = ReturnType<typeof openConnection>;
  const opened = new Map<string, { settings: string; value: Promise<Opened> }>();

  function open(connection: Connection): Promise<Opened> {
    const settings = JSON.stringify(connection, Object.keys(connection).sort());
    const known = opened.get(connection.id);
    if (known?.settings === settings) return known.value;
    const value = credentials
      .forConnection(connection)
      .then((provider) => openConnection(connection, provider));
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

/**
 * Storage for a single-owner instance, from its IGLOO_S3_* settings
 * (docs/spec/format.md, section 7). Throws, naming the variable, when they
 * don't add up.
 */
export function fromEnv(env: Record<string, string | undefined>, ownerDid: string): Storage {
  if (!ownerDid.startsWith("did:")) throw new Error("fromEnv needs the owner's DID");
  const value = (name: string) => env[`IGLOO_S3_${name}`]?.trim() || undefined;

  const bucket = value("BUCKET");
  if (!bucket) throw new Error("IGLOO_S3_BUCKET is not set");
  const endpoint = url("ENDPOINT", value("ENDPOINT"));
  const region =
    value("REGION") ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? (endpoint && "auto");
  if (!region) throw new Error("IGLOO_S3_REGION is not set");
  const accessKeyId = value("ACCESS_KEY_ID");
  const secretAccessKey = value("SECRET_ACCESS_KEY");
  if (!accessKeyId !== !secretAccessKey) {
    throw new Error("Set both IGLOO_S3_ACCESS_KEY_ID and IGLOO_S3_SECRET_ACCESS_KEY, or neither");
  }

  return createStorage(
    staticConnections([
      {
        id: SINGLE_CONNECTION_ID,
        owner: ownerDid,
        bucket,
        prefix: value("PREFIX"),
        endpoint,
        region,
        forcePathStyle: flag("FORCE_PATH_STYLE", value("FORCE_PATH_STYLE")),
        publicUrl: url("PUBLIC_URL", value("PUBLIC_URL")),
        readOnly: flag("READ_ONLY", value("READ_ONLY")),
      },
    ]),
    accessKeyId && secretAccessKey
      ? staticCredentials({ [SINGLE_CONNECTION_ID]: { accessKeyId, secretAccessKey } })
      : defaultCredentials(),
  );
}

/** Strict, so that a typo in IGLOO_S3_READ_ONLY can't quietly allow writes. */
function flag(name: string, value: string | undefined): boolean {
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error(`IGLOO_S3_${name} must be 1 or 0`);
}

function url(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    throw new Error(`IGLOO_S3_${name} must be an http(s) URL`);
  }
  return value.replace(/\/+$/, "");
}
