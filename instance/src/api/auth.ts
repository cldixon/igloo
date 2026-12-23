/** Signing in with an AT Protocol account, and claiming a fresh instance. */
import { parseAuthority } from "@igloo/lexicon";
import {
  createWebSession,
  deleteWebSession,
  deleteWebSessionsFor,
  finishSignIn,
  getWebSession,
  sealer,
  startSignIn,
} from "@igloo/platform";
import { Hono } from "hono";
import { z } from "zod";
import { addAccount, claim, getAccount, getOwner } from "../auth/accounts.ts";
import { ApiError } from "../errors.ts";
import type { Instance } from "../instance.ts";
import { rebuild } from "../publish/rebuild.ts";
import { ensureInstanceRecord } from "../publish/instance-record.ts";
import { ownerCall } from "../publish/records.ts";
import { describe, readJson } from "../util.ts";
import {
  clearSession,
  clearSignIn,
  sameOrigin,
  sessionToken,
  setSession,
  setSignIn,
  signInToken,
  type ConsoleEnv,
} from "./session.ts";

/** Where people come back to after signing in. */
const CONSOLE = "/admin";

type SignInState = { claim?: boolean };

/** `/oauth`: the client's documents, and the return from the account's server. */
export function oauthRoutes(inst: Instance): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });
  app.get("/client-metadata.json", async (c) => c.json((await inst.oauth()).clientMetadata));
  app.get("/jwks.json", async (c) => c.json((await inst.oauth()).jwks));

  app.get("/callback", async (c) => {
    const oauth = await inst.oauth();
    const back = (error: string) => c.redirect(`${CONSOLE}?error=${error}`);
    let did: string;
    let state: SignInState;
    try {
      const result = await finishSignIn(
        oauth,
        { db: inst.db, sealer: sealer(inst.settings.secret) },
        new URL(c.req.url).searchParams,
        signInToken(c, inst),
      );
      did = result.session.did;
      state = result.state as SignInState;
    } catch (error) {
      console.warn(`A sign-in failed: ${describe(error)}`);
      return back("sign_in_failed");
    }
    clearSignIn(c, inst);
    // Don't keep access to accounts that have no business here.
    const turnAway = async (reason: string) => {
      await oauth.revoke(did).catch(() => {});
      return back(reason);
    };

    if (inst.settings.mode === "multi") {
      await addAccount(inst.db, did).run();
      if ((await getAccount(inst.db, did))?.hidden) return turnAway("blocked");
    } else {
      const before = await getOwner(inst.db);
      const owner = before ?? (state.claim ? await claim(inst.db, did) : null);
      if (owner !== did) return turnAway(owner ? "not_owner" : "unclaimed");
      if (!before) {
        console.log(`Claimed by ${did}`);
        void inst.background.run("Setting up after the claim", async () => {
          // An owner who had an instance before gets their datasets back.
          await rebuild(inst, did);
          await ensureInstanceRecord(inst, await ownerCall(inst.oauth(), did), did);
        });
      }
    }
    setSession(c, inst, await createWebSession(inst.db, did));
    return c.redirect(CONSOLE);
  });
  return app;
}

const loginRequest = z.object({
  handle: z.string().trim().min(1, "Enter your handle").max(2048),
  setupCode: z.string().max(200).optional(),
});

/** `/api/auth` */
export function authRoutes(inst: Instance): Hono<ConsoleEnv> {
  const app = new Hono<ConsoleEnv>();
  app.use("*", sameOrigin(inst));

  app.post("/login", async (c) => {
    const { handle: typed, setupCode = "" } = await readJson(c.req.raw, loginRequest);
    // Only a handle or a DID. The library would also take a URL, and then this
    // server would fetch whatever a stranger names.
    const handle = parseAuthority(typed.replace(/^@/, ""));
    if (!handle) throw new ApiError(400, "SignInFailed", "Enter a handle, like maya.example.com");
    const state: SignInState = {};
    if (inst.settings.mode === "single" && !(await getOwner(inst.db))) {
      const right = inst.setupCode.check(setupCode, c.env.client);
      if (right === "limited") {
        throw new ApiError(429, "TooManyAttempts", "Too many wrong setup codes. Wait ten minutes.");
      }
      if (!right) throw new ApiError(403, "WrongSetupCode", "That setup code is not right");
      state.claim = true;
    }
    if (inst.limits.signIn.take(c.env.client) > 0) {
      throw new ApiError(429, "TooManyAttempts", "Too many sign-ins. Wait a few minutes.");
    }
    try {
      const { url, cookie } = await startSignIn(await inst.oauth(), handle, {
        cookie: signInToken(c, inst),
        state,
      });
      setSignIn(c, inst, cookie);
      return c.json({ url });
    } catch (error) {
      console.warn(`Couldn't start a sign-in: ${describe(error)}`);
      throw new ApiError(400, "SignInFailed", `Couldn't start signing in as ${handle}`);
    }
  });

  app.post("/logout", async (c) => {
    const token = sessionToken(c, inst);
    const did = await getWebSession(inst.db, token);
    await deleteWebSession(inst.db, token);
    // The account's sign-in stays: publishing tokens work through it.
    clearSession(c, inst);
    if (did && c.req.query("everywhere") === "1") {
      await deleteWebSessionsFor(inst.db, did);
      await (await inst.oauth()).revoke(did).catch(() => {});
    }
    return c.json({ ok: true });
  });
  return app;
}
