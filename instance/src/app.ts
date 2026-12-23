import { Hono } from "hono";
import { oauthRoutes } from "./api/auth.ts";
import { createConsole } from "./api/console.ts";
import { onError } from "./api/errors.ts";
import { createTools, TOOL_ROUTES } from "./api/tools.ts";
import { clientOf, type Client } from "./client.ts";
import { tooMany } from "./gate/index.ts";
import type { Instance } from "./instance.ts";
import { staticFiles } from "./static.ts";

/** What the server knows about a request besides the request. */
export type Incoming = { /** The socket's other end. */ address?: string };

/**
 * All of an instance's routes. The gate, the tool API and the console API are
 * separate apps, so none of them shares middleware or error answers with another.
 */
export function createApp(inst: Instance, webDirectory: string): Hono<{ Bindings: Incoming }> {
  const app = new Hono<{ Bindings: Incoming; Variables: { client: Client } }>();
  const tools = createTools(inst);
  const consoleApi = createConsole(inst);
  const pages = staticFiles(webDirectory, inst.settings);
  const { publicUrl, clientIpHeader } = inst.settings;

  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("client", clientOf(c.req.raw.headers, c.env?.address, clientIpHeader));
    await next();
    c.header("x-content-type-options", "nosniff");
    if (publicUrl.startsWith("https:")) c.header("strict-transport-security", "max-age=31536000");
  });
  app.get("/healthz", async (c) => {
    await inst.db.prepare("SELECT 1").first();
    return c.json({ ok: true });
  });
  app.all("/igloo/v1/*", (c) => {
    if (TOOL_ROUTES.has(c.req.path)) return tools.fetch(c.req.raw);
    // Before anything is looked up, so being refused here says nothing about a dataset.
    const limiter = c.req.path === "/igloo/v1/links" ? inst.limits.links : inst.limits.gate;
    const wait = limiter.take(c.get("client"));
    if (wait > 0) return tooMany(wait);
    const client = c.get("client");
    return inst.gate.fetch(c.req.raw, { spend: (n) => inst.limits.signed.take(client, n) });
  });
  app.all("/api/*", (c) => consoleApi.fetch(c.req.raw, { client: c.get("client") }));
  app.route("/oauth", oauthRoutes(inst));
  app.get("*", (c) => pages(c.req.path));
  return app as unknown as Hono<{ Bindings: Incoming }>;
}
