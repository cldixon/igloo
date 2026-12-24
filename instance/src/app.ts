import { RESERVED_SLUGS } from "@igloo/api";
import { Hono, type Context } from "hono";
import { apiRoutes } from "./api.ts";
import { canRead } from "./auth/caller.ts";
import { ApiError, notFound } from "./errors.ts";
import { preflight, withCors } from "./files.ts";
import type { Instance } from "./instance.ts";
import { answerMcp } from "./mcp.ts";
import type { Pages } from "./pages.ts";
import type { Opened } from "./reading.ts";
import { addressed, identified, type HonoEnv } from "./request.ts";
import { describe } from "./util.ts";

/** Every address of an instance (docs/spec.md, sections 2, 4 and 8). */
export function createApp(inst: Instance, pages: Pages): Hono<HonoEnv> {
  // `/api/v1/` is `/api/v1`. Files' addresses are read below as they came.
  const app = new Hono<HonoEnv>({ strict: false });
  type C = Context<HonoEnv>;

  app.onError((error, c) => {
    const isFile = !/^\/(api|mcp)(\/|$)/.test(c.req.path);
    const response = answerError(error);
    return isFile ? withCors(response) : response;
  });
  app.use(addressed(inst));
  if (inst.settings.publicUrl?.startsWith("https:")) {
    app.use(async (c, next) => {
      await next();
      c.header("strict-transport-security", "max-age=31536000");
    });
  }

  app.get("/healthz", async (c) => {
    await inst.db.prepare("SELECT 1").first();
    return c.text("ok");
  });

  app.use("/api/*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
  });
  app.use("/api/v1/*", identified(inst));
  app.route("/api/v1", apiRoutes(inst));
  app.all("/api/*", () => {
    throw notFound();
  });
  app.all("/mcp", (c) => answerMcp(inst, c.req.raw));

  app.on(["GET", "HEAD", "OPTIONS"], "*", async (c) => {
    const { pathname } = new URL(c.req.url);
    const [, first = "", ...rest] = pathname.split("/");
    if (first === "s" && rest[0]) {
      const [secret, ...path] = rest;
      return site(c, path, () => inst.reading.share(secret!));
    }
    if (c.req.method === "OPTIONS") return preflight();
    if (first === "" || RESERVED_SLUGS.has(first)) return pages.page(200);
    const asset = pages.asset(pathname);
    if (asset) return asset;
    await identified(inst)(c, async () => {});
    return site(c, rest, () => inst.reading.dataset(decode(first) ?? "", c.get("caller")));
  });
  app.all("*", () => {
    throw new ApiError(405, "InvalidRequest", "Files here can only be read.", {
      hint: "Upload with POST /api/v1/datasets/<name>/uploads.",
    });
  });
  return app;

  /** A dataset's or a share's addresses: a page when there is no path or it ends in "/", else a file. */
  async function site(c: C, segments: string[], open: () => Promise<Opened>): Promise<Response> {
    if (c.req.method === "OPTIONS") return preflight();
    const opened = await open().catch((error) => {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    });
    if (segments.length === 0 || segments.at(-1) === "") {
      if (!opened) return pages.page(404);
      const { row } = opened;
      const isPublic = !opened.shared && canRead({ kind: "anyone" }, row);
      return pages.page(
        200,
        isPublic
          ? { title: row.title ?? row.slug, description: row.description ?? undefined }
          : undefined,
      );
    }
    if (!opened) throw notFound();
    const path = segments.map(decode);
    if (path.includes(null)) throw notFound();
    return inst.reading.serve(opened, path.join("/"), c.req.raw);
  }
}

/** One segment of an address. Null when it isn't valid percent-encoding. */
function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function answerError(error: unknown): Response {
  if (error instanceof ApiError) return error.response();
  console.error(describe(error));
  return new ApiError(500, "Failed", "Something went wrong in Igloo.", {
    hint: "Its log says more.",
  }).response();
}
