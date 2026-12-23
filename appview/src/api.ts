/**
 * The JSON side of the site: the public API, hints, MCP and sign-in. Nothing
 * here takes a file. site.ts refuses upload-shaped requests before they get
 * this far, and uploads.test.ts walks every route to check.
 */
import { COLLECTIONS, NSID, isSlug, parseAtUri, validateNotifyRecordInput } from "@igloo/lexicon";
import { searchQuery, type OwnerResponse } from "@igloo/lexicon/api";
import { WEB_SESSION_COOKIE } from "@igloo/platform";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { getCookie } from "hono/cookie";
import type { RateLimiter } from "./limits.ts";
import { handleMcp } from "./mcp.ts";
import { BadCursorError } from "./queries.ts";
import { SOFTWARE_VERSION } from "./settings.ts";
import type { Site } from "./site.ts";

export type SiteEnv = {
  Bindings: {
    /** Rate-limiting key for the caller (see clientKey). */
    client: string;
  };
};

type Ctx = Context<SiteEnv>;

export function createApi(site: Site): Hono<SiteEnv> {
  const { limiters, queries } = site;
  const app = new Hono<SiteEnv>();

  const limited = (limiter: RateLimiter) => async (c: Ctx, next: () => Promise<void>) => {
    const wait = limiter.take(c.env.client);
    if (wait > 0) return tooMany(c, wait);
    await next();
  };
  const publicCors = cors({ origin: "*", maxAge: 86_400 });

  app.get("/healthz", async (c) => {
    try {
      await site.db.prepare("SELECT 1").first();
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  app.use("/api/v1/*", publicCors, limited(limiters.api));

  app.get("/api/v1/info", (c) => c.json({ igloo: 1, software: SOFTWARE_VERSION, uploads: false }));

  app.get("/api/v1/search", async (c) => {
    const query = searchQuery.safeParse(c.req.query());
    if (!query.success) {
      return invalid(
        c,
        query.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }
    try {
      return c.json(await queries.search(query.data));
    } catch (error) {
      if (error instanceof BadCursorError) return invalid(c, error.message);
      throw error;
    }
  });

  app.get("/api/v1/datasets/:authority/:slug", async (c) => {
    const { authority, slug } = c.req.param();
    const found = isSlug(slug) ? await queries.dataset(authority, slug) : null;
    return found ? c.json(found) : notFound(c, "No such dataset here");
  });

  app.get("/api/v1/owners/:authority", async (c) => {
    const owner = await queries.owner(c.req.param("authority"));
    if (!owner) return notFound(c, "No such owner here");
    const body: OwnerResponse = { owner, datasets: await queries.ownerDatasets(owner.did) };
    return c.json(body);
  });

  // A hint that a record changed, from anyone. The record is re-fetched from
  // its owner's PDS, so a false hint costs one request and changes nothing.
  app.use(`/xrpc/${NSID.notifyRecord}`, publicCors);
  app.post(`/xrpc/${NSID.notifyRecord}`, limited(limiters.notifyByIp), async (c) => {
    const input = validateNotifyRecordInput(await c.req.json().catch(() => null));
    if (!input.ok) return invalid(c, input.errors.join("; "));
    const { did, collection } = parseAtUri(input.value.uri)!;
    if (!(COLLECTIONS as readonly string[]).includes(collection)) {
      return invalid(c, `${collection} is not indexed`);
    }
    const wait = limiters.notifyByRepo.take(did);
    if (wait > 0) return tooMany(c, wait);
    if ((await site.jobs.hint([input.value.uri])) > 0) return tooMany(c, 300);
    return c.json({});
  });

  app.use("/mcp", cors({ origin: "*", exposeHeaders: ["mcp-protocol-version"] }));
  app.post("/mcp", limited(limiters.mcp), (c) => handleMcp(c.req.raw, queries));
  // No sessions, so there is no stream to open and nothing to delete.
  app.on(["GET", "DELETE"], "/mcp", (c) =>
    c.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed: this server is stateless" },
        id: null,
      },
      405,
      { allow: "POST" },
    ),
  );

  app.route("/", site.auth.routes);

  app.get("/api/admin/stats", async (c) => {
    const viewer = await site.auth.viewer(getCookie(c, WEB_SESSION_COOKIE));
    if (!viewer?.admin) return notFound(c, "Not found");
    return c.json(await site.stats());
  });

  app.notFound((c) => notFound(c, "Not found"));
  app.onError((error, c) => {
    console.error(`${c.req.method} ${c.req.path} failed`, error);
    return c.json({ error: "InternalError", message: "Something went wrong here" }, 500);
  });
  return app;
}

const invalid = (c: Ctx, message: string) => c.json({ error: "InvalidRequest", message }, 400);
const notFound = (c: Ctx, message: string) => c.json({ error: "NotFound", message }, 404);
const tooMany = (c: Ctx, seconds: number) =>
  c.json({ error: "RateLimited", message: `Try again in ${seconds} s` }, 429, {
    "retry-after": String(seconds),
  });
