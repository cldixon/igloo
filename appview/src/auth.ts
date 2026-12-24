/**
 * Sign-in with AT Protocol. Identity only: the bare `atproto` scope can't
 * read or change anything in the account, and the tokens are revoked as soon
 * as the DID is known. Admins are the DIDs in IGLOO_ADMIN_DIDS.
 */
import { isHandle } from "@igloo/lexicon";
import {
  SIGN_IN_COOKIE_SECONDS,
  WEB_SESSION_TTL_MS,
  createWebSession,
  deleteWebSession,
  finishSignIn,
  getSetting,
  getWebSession,
  isLoopback,
  oauthClientFor,
  resolveDid,
  sealer,
  setSetting,
  signInCookie,
  startSignIn,
  webSessionCookie,
  type FetchLike,
  type SqlDatabase,
} from "@igloo/platform";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Limiters } from "./limits.ts";
import type { SiteEnv } from "./api.ts";
import type { Settings } from "./settings.ts";

export type Viewer = { did: string; handle: string | null; admin: boolean } | null;

const viewerKey = (did: string) => `viewer_handle:${did}`;

export class Auth {
  readonly routes = new Hono<SiteEnv>();

  constructor(
    private readonly db: SqlDatabase,
    private readonly settings: Settings,
    private readonly fetch: FetchLike,
    private readonly limiters: Limiters,
  ) {
    const { routes } = this;
    routes.get("/oauth/client-metadata.json", async (c) =>
      c.json((await this.client()).clientMetadata),
    );
    routes.get("/oauth/jwks.json", async (c) => c.json((await this.client()).jwks));
    routes.get("/oauth/callback", (c) => this.callback(c));
    routes.post("/login", (c) => this.login(c));
    routes.post("/logout", (c) => this.logout(c));
  }

  get sessionCookie(): string {
    return webSessionCookie(this.settings.publicUrl);
  }

  private cookie() {
    const secure = !isLoopback(this.settings.publicUrl);
    return { httpOnly: true, secure, sameSite: "Lax", path: "/" } as const;
  }

  /** Who a session cookie belongs to. */
  async viewer(token: string | undefined): Promise<Viewer> {
    const did = await getWebSession(this.db, token);
    if (!did) return null;
    return {
      did,
      handle: await getSetting(this.db, viewerKey(did)),
      admin: this.settings.adminDids.has(did),
    };
  }

  private client() {
    const { publicUrl, secret, plcUrl, handleResolver } = this.settings;
    return oauthClientFor(this.db, publicUrl, {
      scope: "atproto",
      clientName: "Igloo",
      sealer: sealer(secret),
      fetch: this.fetch,
      plcDirectoryUrl: plcUrl,
      handleResolverUrl: handleResolver ?? undefined,
    });
  }

  private sameOrigin(c: Context<SiteEnv>): boolean {
    return c.req.header("origin") === this.settings.publicUrl;
  }

  private async login(c: Context<SiteEnv>) {
    if (!this.sameOrigin(c)) return c.text("Cross-origin request refused", 403);
    const form = await c.req.parseBody();
    const handle = String(form.handle ?? "")
      .trim()
      .replace(/^@/, "")
      .toLowerCase()
      .slice(0, 253);
    const back = (error: string) =>
      c.redirect(`/login?${new URLSearchParams({ error, handle })}`, 303);
    if (this.limiters.signIn.take(c.env.client) > 0) return back("busy");
    // Only handles: a DID or URL here would make this server fetch whatever it names.
    if (!isHandle(handle)) return back("handle");
    try {
      const name = signInCookie(this.settings.publicUrl);
      const { url, cookie } = await startSignIn(await this.client(), handle, {
        cookie: getCookie(c, name),
      });
      setCookie(c, name, cookie, { ...this.cookie(), maxAge: SIGN_IN_COOKIE_SECONDS });
      return c.redirect(url, 303);
    } catch (error) {
      console.warn("Sign-in couldn't start:", error instanceof Error ? error.message : error);
      return back("authorize");
    }
  }

  private async callback(c: Context<SiteEnv>) {
    try {
      const client = await this.client();
      const name = signInCookie(this.settings.publicUrl);
      const { session } = await finishSignIn(
        client,
        { db: this.db, sealer: sealer(this.settings.secret) },
        new URL(c.req.url).searchParams,
        getCookie(c, name),
      );
      deleteCookie(c, name, this.cookie());
      const { did } = session;
      await client.revoke(did).catch(() => {});
      const identity = await resolveDid(did, {
        plcDirectory: this.settings.plcUrl,
        fetch: this.fetch,
      }).catch(() => null);
      if (identity?.handle) await setSetting(this.db, viewerKey(did), identity.handle);
      setCookie(c, this.sessionCookie, await createWebSession(this.db, did), {
        ...this.cookie(),
        maxAge: Math.floor(WEB_SESSION_TTL_MS / 1000),
      });
      return c.redirect(this.settings.adminDids.has(did) ? "/admin" : "/account", 303);
    } catch (error) {
      console.warn("Sign-in didn't complete:", error instanceof Error ? error.message : error);
      return c.redirect("/login?error=callback", 303);
    }
  }

  private async logout(c: Context<SiteEnv>) {
    if (!this.sameOrigin(c)) return c.text("Cross-origin request refused", 403);
    await deleteWebSession(this.db, getCookie(c, this.sessionCookie));
    deleteCookie(c, this.sessionCookie, this.cookie());
    return c.redirect("/", 303);
  }
}
