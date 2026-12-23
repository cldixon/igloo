/** Who is asking, as far as limits need to know, and what each of them may ask. */
import { clientKey, isPrivateAddress, RateLimiter } from "@igloo/platform";

/** `null`: behind a proxy that hasn't been named, where everyone looks the same. */
export type Client = string | null;

/** What Bun knows about a request, passed on to the routes. */
export type Bindings = { client: Client };

/**
 * The caller's address, from the header a trusted proxy sets
 * (IGLOO_CLIENT_IP_HEADER) or else from the socket. The header's last entry is
 * the one the proxy added; earlier ones are whatever the caller wrote.
 */
export function clientOf(
  headers: Headers,
  address: string | undefined,
  proxyHeader: string | undefined,
): Client {
  const key = clientKey(
    proxyHeader ? headers.get(proxyHeader)?.split(",").at(-1)?.trim() : address,
  );
  return key === "unknown" || (!proxyHeader && isPrivateAddress(address!)) ? null : key;
}

/** Everyone behind an unnamed proxy shares one allowance, so it has to be larger. */
const SHARED = 10;

export class ClientLimiter {
  private readonly each: RateLimiter;
  private readonly shared: RateLimiter;

  constructor(rate: { max: number; perMs: number }) {
    this.each = new RateLimiter(rate);
    this.shared = new RateLimiter({ ...rate, max: rate.max * SHARED });
  }

  /** Seconds to wait, or 0. */
  take(client: Client, cost = 1): number {
    return client === null ? this.shared.take("", cost) : this.each.take(client, cost);
  }
}

const MINUTE = 60_000;

export const createLimits = () => ({
  /**
   * Links to files. Asking for a private dataset makes this server ask the
   * owner's PDS, so it is also a limit on what a stranger can make it send.
   */
  links: new ClientLimiter({ max: 300, perMs: MINUTE }),
  /** The links themselves: signing one takes about a third of a millisecond. */
  signed: new ClientLimiter({ max: 40_000, perMs: MINUTE }),
  /** The gate's plain URLs. A query engine reads a large file in many small ranges. */
  gate: new ClientLimiter({ max: 6000, perMs: MINUTE }),
  /** Starting a sign-in looks up whichever handle a stranger names. */
  signIn: new ClientLimiter({ max: 20, perMs: 10 * MINUTE }),
});
export type Limits = ReturnType<typeof createLimits>;
