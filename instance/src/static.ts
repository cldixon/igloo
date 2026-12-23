/** The console's built pages. Only files found at start are served. */
import { isLoopback } from "@igloo/platform";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Settings } from "./settings.ts";

/**
 * What the pages may load. Text in them comes from other people's datasets, so
 * if some of it were ever taken for markup, this keeps it from running.
 * The same policy as the main site's (appview/web/svelte.config.js).
 */
export function contentSecurityPolicy(
  html: string,
  { publicUrl, bucket }: Pick<Settings, "publicUrl" | "bucket">,
): string {
  // The page's own start-up script is inline. Its hash allows it and no other.
  const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
    ([, code]) => `'sha256-${createHash("sha256").update(code!).digest("base64")}'`,
  );
  // Files come straight from buckets and other instances. Those are https,
  // except on a developer's machine or with a bucket on the owner's network.
  const plain = [
    ...(bucket.endpoint?.startsWith("http:") ? [new URL(bucket.endpoint).origin] : []),
    ...(isLoopback(publicUrl) ? ["http://127.0.0.1:*", "http://localhost:*"] : []),
  ];
  return [
    "default-src 'self'",
    // The query panel loads DuckDB-WASM, pinned, from jsDelivr.
    ["script-src 'self' 'wasm-unsafe-eval' blob: https://cdn.jsdelivr.net", ...inline].join(" "),
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://cdn.bsky.app",
    ["connect-src 'self' https:", ...plain].join(" "),
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

export function staticFiles(
  directory: string,
  settings: Pick<Settings, "publicUrl" | "bucket">,
): (pathname: string) => Response {
  const files = new Map<string, string>();
  if (existsSync(join(directory, "index.html"))) {
    for (const path of new Bun.Glob("**/*").scanSync({ cwd: directory, onlyFiles: true })) {
      files.set(`/${path.replaceAll("\\", "/")}`, join(directory, path));
    }
  }
  const index = files.get("/index.html");
  const headers = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    "content-security-policy": contentSecurityPolicy(
      index ? readFileSync(index, "utf8") : "",
      settings,
    ),
  };
  return (pathname) => {
    const found = files.get(pathname);
    const page = found ?? index;
    if (!page) return new Response("The console has not been built.\n", { status: 503 });
    // A missing asset is missing; any other path is a page the app draws.
    if (!found && pathname.startsWith("/_app/"))
      return new Response("Not found\n", { status: 404 });
    return new Response(Bun.file(page), {
      headers: {
        ...headers,
        "cache-control":
          found && pathname.startsWith("/_app/immutable/")
            ? "public, max-age=31536000, immutable"
            : "no-cache",
      },
    });
  };
}
