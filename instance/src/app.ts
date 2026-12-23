import { Hono } from "hono";
import { oauthRoutes } from "./api/auth.ts";
import { createConsole } from "./api/console.ts";
import { onError } from "./api/errors.ts";
import { createTools, TOOL_ROUTES } from "./api/tools.ts";
import type { Instance } from "./instance.ts";
import { staticFiles } from "./static.ts";

/**
 * All of an instance's routes. The gate, the tool API and the console API are
 * separate apps, so none of them shares middleware or error answers with another.
 */
export function createApp(inst: Instance, webDirectory: string): Hono {
  const app = new Hono();
  const tools = createTools(inst);
  const consoleApi = createConsole(inst);
  const pages = staticFiles(webDirectory);

  app.onError(onError);
  app.get("/healthz", async (c) => {
    await inst.db.prepare("SELECT 1").first();
    return c.json({ ok: true });
  });
  app.all("/igloo/v1/*", (c) => (TOOL_ROUTES.has(c.req.path) ? tools : inst.gate).fetch(c.req.raw));
  app.all("/api/*", (c) => consoleApi.fetch(c.req.raw));
  app.route("/oauth", oauthRoutes(inst));
  app.get("*", (c) => pages(c.req.path));
  return app;
}
