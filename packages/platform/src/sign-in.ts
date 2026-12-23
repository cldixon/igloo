/**
 * Tying a sign-in to the browser that started it.
 *
 * Without this, someone could start signing in with their own account and give
 * the last link to somebody else, who would then be using, and filling, an
 * account that isn't theirs. So the browser gets a short-lived cookie, the
 * sign-in remembers its hash, and only that browser can finish.
 */
import type { OAuthClient, OAuthSession } from "@atproto/oauth-client";
import { sqlStateStore } from "./oauth.ts";
import type { Sealer } from "./secrets.ts";
import type { SqlDatabase } from "./sql.ts";
import { cookieName, generateToken, hashToken } from "./web-sessions.ts";

export const signInCookie = (publicUrl: string) => cookieName(publicUrl, "igloo_sign_in");
/** As long as a sign-in may take. */
export const SIGN_IN_COOKIE_SECONDS = 60 * 60;

export class SignInError extends Error {
  override readonly name = "SignInError";
}

/**
 * Where to send the browser, and the cookie to give it. Pass the cookie it
 * already has, so that two tabs signing in at once both work.
 */
export async function startSignIn(
  oauth: OAuthClient,
  handleOrDid: string,
  options: { cookie?: string; state?: Record<string, unknown> } = {},
): Promise<{ url: string; cookie: string }> {
  const cookie = /^[\w-]{32}$/.test(options.cookie ?? "") ? options.cookie! : generateToken(24);
  const state = JSON.stringify({ state: options.state ?? {}, browser: await hashToken(cookie) });
  return { url: String(await oauth.authorize(handleOrDid, { state })), cookie };
}

/**
 * Finish a sign-in from the callback's parameters. The browser is checked
 * before the code is used, so a stranger's click can't replace the access an
 * account already gave.
 */
export async function finishSignIn(
  oauth: OAuthClient,
  { db, sealer }: { db: SqlDatabase; sealer?: Sealer },
  params: URLSearchParams,
  cookie: string | undefined,
): Promise<{ session: OAuthSession; state: Record<string, unknown> }> {
  const pending = await sqlStateStore(db, sealer).get(params.get("state") ?? "");
  if (!pending?.appState) throw new SignInError("Not a sign-in that is under way");
  const { state, browser } = JSON.parse(pending.appState) as {
    state: Record<string, unknown>;
    browser: string;
  };
  if (!cookie || (await hashToken(cookie)) !== browser) {
    throw new SignInError("The sign-in was started in another browser");
  }
  const { session } = await oauth.callback(params);
  return { session, state };
}
