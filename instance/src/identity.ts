/** Who is who: DIDs, their PDS and their handles. */
import { isDid, isHandle, parseAuthority } from "@igloo/lexicon";
import {
  createHandleResolver,
  resolveDid,
  type FetchLike,
  type ResolvedIdentity,
} from "@igloo/platform";
import { ApiError } from "./errors.ts";

export interface Identity {
  /** Remembered for a few minutes; addresses rarely change. */
  resolve(did: string): Promise<ResolvedIdentity>;
  /** The DID for a handle or DID that someone typed, checked in both directions. */
  find(handleOrDid: string): Promise<{ did: string; handle?: string }>;
  /** The handle a DID claims, if the handle agrees. */
  handleOf(did: string): Promise<string | undefined>;
  /** Forget an address that turned out not to answer. */
  forget(did: string): void;
}

const TTL_MS = 5 * 60_000;

type Remembered<T> = Map<string, { at: number; value: Promise<T> }>;

function remember<T>(map: Remembered<T>, did: string, value: Promise<T>): void {
  map.delete(did);
  map.set(did, { at: Date.now(), value });
  if (map.size > 1000) map.delete(map.keys().next().value!);
}

export function createIdentity(options: {
  plcUrl?: string;
  handleResolver?: string;
  /** For addresses strangers choose. */
  fetch?: FetchLike;
}): Identity {
  const known: Remembered<ResolvedIdentity> = new Map();
  const verified: Remembered<string | undefined> = new Map();
  const handles = createHandleResolver({
    handleResolverUrl: options.handleResolver,
    fetch: options.fetch,
  });

  const identity: Identity = {
    resolve(did) {
      const hit = known.get(did);
      if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
      const value = resolveDid(did, { plcDirectory: options.plcUrl, fetch: options.fetch });
      remember(known, did, value);
      value.catch(() => {
        if (known.get(did)?.value === value) known.delete(did);
      });
      return value;
    },
    async find(input) {
      const authority = parseAuthority(input.trim().replace(/^@/, ""));
      if (!authority) throw new ApiError(400, "UnknownPerson", "Expected a handle or a DID");
      if (isDid(authority)) {
        const handle = await identity.handleOf(authority);
        return { did: authority, ...(handle && { handle }) };
      }
      const did = await lookUp(authority);
      const claimed = did && (await identity.resolve(did).catch(() => null))?.handle;
      if (!did || claimed?.toLowerCase() !== authority) {
        throw new ApiError(400, "UnknownPerson", `Couldn't find an account for ${authority}`);
      }
      return { did, handle: authority };
    },
    async handleOf(did) {
      const hit = verified.get(did);
      if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
      // Pages ask on every visit, and visitors choose how many of those there are.
      const value = checkHandle(did);
      remember(verified, did, value);
      return value;
    },
    forget: (did) => void known.delete(did),
  };

  async function checkHandle(did: string): Promise<string | undefined> {
    const handle = (await identity.resolve(did).catch(() => null))?.handle?.toLowerCase();
    if (!handle || !isHandle(handle)) return undefined;
    return (await lookUp(handle)) === did ? handle : undefined;
  }

  async function lookUp(handle: string): Promise<string | null> {
    return handles.resolve(handle, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  }
  return identity;
}
