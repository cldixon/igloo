/**
 * The SvelteKit pages, run in this process. The build (web/adapter.js) leaves
 * a server bundle and static files in dist/pages; nothing is proxied.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Site } from "./site.ts";

/** What a page's `event.platform` holds. */
export type PagesPlatform = { site: Site; client: string };

/** The part of SvelteKit's Server used here. */
type KitServer = {
  init(options: { env: Record<string, string> }): Promise<void>;
  respond(
    request: Request,
    options: { platform: PagesPlatform; getClientAddress: () => string },
  ): Promise<Response>;
};
type KitBuild = {
  Server: new (manifest: unknown) => KitServer;
  manifest: { appPath: string; assets: Set<string>; mimeTypes: Record<string, string> };
};

export type Pages = {
  respond: (request: Request, platform: PagesPlatform) => Promise<Response>;
};

/** Beside the bundled server (dist/), or in dist/ when running from src/. */
export function pagesDirectory(): string {
  const beside = join(import.meta.dir, "pages");
  return existsSync(beside) ? beside : join(import.meta.dir, "../dist/pages");
}

export async function loadPages(directory = pagesDirectory()): Promise<Pages> {
  const entry = join(directory, "entry.js");
  if (!existsSync(entry)) {
    throw new Error(`No built pages in ${directory}: run "bun run build:pages" in appview/`);
  }
  const { Server, manifest } = (await import(entry)) as KitBuild;
  const server = new Server(manifest);
  await server.init({ env: {} });
  const immutable = `/${manifest.appPath}/immutable/`;

  return {
    async respond(request, platform) {
      const { pathname } = new URL(request.url);
      // Only files the build listed, so a path can't reach anything else on disk.
      const isAsset =
        manifest.assets.has(pathname.slice(1)) ||
        (pathname.startsWith(`/${manifest.appPath}/`) && !pathname.includes(".."));
      if (isAsset && (request.method === "GET" || request.method === "HEAD")) {
        const file = Bun.file(join(directory, "client", pathname));
        if (await file.exists()) {
          return new Response(file, {
            headers: {
              "cache-control": pathname.startsWith(immutable)
                ? "public, max-age=31536000, immutable"
                : "public, max-age=3600",
            },
          });
        }
      }
      return server.respond(request, {
        platform,
        getClientAddress: () => platform.client,
      });
    },
  };
}
