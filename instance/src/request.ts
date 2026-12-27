/** What the server works out about a request before any route sees it. */
import { clientKey, isPrivateAddress } from "@igloo/platform";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Client } from "./auth/attempts.ts";
import { callerOf, type Caller } from "./auth/caller.ts";
import { SESSION_SECONDS } from "./auth/owner.ts";
import { ApiError } from "./errors.ts";
import type { Instance } from "./instance.ts";

export type HonoEnv = {
  Bindings: { /** The socket's other end. */ address?: string };
  Variables: {
    /** This instance's address, as the caller knows it. */
    origin: string;
    client: Client;
    caller: Caller;
  };
};

/** Set `origin` and `client`. */
export const addressed =
  ({ settings }: Instance): MiddlewareHandler<HonoEnv> =>
  async (c, next) => {
    c.set("origin", settings.publicUrl ?? ownOrigin(c.req.raw));
    c.set("client", clientOf(c.req.raw.headers, c.env?.address, settings.clientIpHeader));
    await next();
  };

/**
 * Set `caller`, and refuse a change made from another site's page. A cookie
 * always needs the instance's own `Origin`; without one, a wrong `Origin` is
 * refused too, so no page can sign its visitor in here. A token is proof enough.
 */
export const identified =
  ({ db, owner, settings }: Instance): MiddlewareHandler<HonoEnv> =>
  async (c, next) => {
    const cookie = getCookie(c, cookieName(c));
    const caller = await callerOf(db, owner, c.req.header("authorization") ?? null, cookie);
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method) && caller.kind !== "token") {
      const from = c.req.header("origin");
      const own = c.get("origin");
      const same = settings.publicUrl
        ? from === own
        : // A proxy may not say that it speaks https, so only the host can be compared.
          from !== undefined && URL.canParse(from) && new URL(from).host === new URL(own).host;
      if (!same && (caller.kind === "owner" || from !== undefined)) {
        throw new ApiError(403, "BadOrigin", "This request came from another address.", {
          hint: `Open Igloo at ${own}. If that isn't its address, set IGLOO_PUBLIC_URL.`,
        });
      }
    }
    c.set("caller", caller);
    await next();
  };

export function ownOrigin(req: Request): string {
  const { protocol, host } = new URL(req.url);
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  return `${forwarded === "https" || forwarded === "http" ? `${forwarded}:` : protocol}//${host}`;
}

/**
 * The caller's address, from the header a trusted proxy sets or else from the
 * socket. The header's last entry is the one the proxy added. A private address
 * without a named proxy is most likely one: then nobody can be told apart.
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

// --- The session cookie -------------------------------------------------------

const isSecure = (c: Context<HonoEnv>) => c.get("origin").startsWith("https:");
/** With the `__Host-` prefix, a page on a sibling subdomain can't plant one. */
const cookieName = (c: Context<HonoEnv>) => `${isSecure(c) ? "__Host-" : ""}igloo_session`;
const cookieOptions = (c: Context<HonoEnv>) =>
  ({ httpOnly: true, secure: isSecure(c), sameSite: "Lax", path: "/" }) as const;

export const setSession = (c: Context<HonoEnv>, token: string) =>
  setCookie(c, cookieName(c), token, { ...cookieOptions(c), maxAge: SESSION_SECONDS });
export const clearSession = (c: Context<HonoEnv>) =>
  void deleteCookie(c, cookieName(c), cookieOptions(c));
