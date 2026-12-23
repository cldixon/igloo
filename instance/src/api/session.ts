/** The console's sign-in cookie, and the guard on every console route. */
import { getWebSession, isLoopback, WEB_SESSION_COOKIE, WEB_SESSION_TTL_MS } from "@igloo/platform";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getAccount, getOwner } from "../auth/accounts.ts";
import { ApiError } from "../errors.ts";
import type { Instance } from "../instance.ts";

export type ConsoleEnv = { Variables: { owner: string } };

export const sessionToken = (c: Context) => getCookie(c, WEB_SESSION_COOKIE);

export function setSession(c: Context, inst: Instance, token: string): void {
  setCookie(c, WEB_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: !isLoopback(inst.settings.publicUrl),
    sameSite: "Lax",
    path: "/",
    maxAge: Math.floor(WEB_SESSION_TTL_MS / 1000),
  });
}

export const clearSession = (c: Context) => void deleteCookie(c, WEB_SESSION_COOKIE, { path: "/" });

/** The signed-in account, if it still has one here. */
export async function signedIn(c: Context, inst: Instance): Promise<string | null> {
  const did = await getWebSession(inst.db, sessionToken(c));
  if (!did) return null;
  const known =
    inst.settings.mode === "single"
      ? did === (await getOwner(inst.db))
      : (await getAccount(inst.db, did))?.hidden === 0;
  return known ? did : null;
}

/**
 * Requests that change something must come from the console's own pages. With
 * SameSite cookies this keeps other sites from acting as the owner.
 */
export function sameOrigin(inst: Instance): MiddlewareHandler {
  return async (c, next) => {
    const reads = c.req.method === "GET" || c.req.method === "HEAD";
    if (!reads && c.req.header("origin") !== inst.settings.publicUrl) {
      throw new ApiError(403, "CrossOrigin", "This request came from another site");
    }
    await next();
  };
}

export function requireSession(inst: Instance): MiddlewareHandler<ConsoleEnv> {
  return async (c, next) => {
    const owner = await signedIn(c, inst);
    if (!owner) throw new ApiError(401, "SignedOut", "Sign in first");
    c.set("owner", owner);
    await next();
  };
}
