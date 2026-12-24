/** The console's built pages. Only files found at start are served. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pageHeaders } from "./csp.ts";
import type { Settings } from "./settings.ts";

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
  const headers = pageHeaders(index ? readFileSync(index, "utf8") : "", settings);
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
