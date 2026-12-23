/** The console's built pages. Only files found at start are served. */
import { existsSync } from "node:fs";
import { join } from "node:path";

const HEADERS = {
  "x-content-type-options": "nosniff",
  // No other site may put the console in a frame.
  "content-security-policy": "frame-ancestors 'none'",
  "referrer-policy": "strict-origin-when-cross-origin",
};

export function staticFiles(directory: string): (pathname: string) => Response {
  const files = new Map<string, string>();
  if (existsSync(join(directory, "index.html"))) {
    for (const path of new Bun.Glob("**/*").scanSync({ cwd: directory, onlyFiles: true })) {
      files.set(`/${path.replaceAll("\\", "/")}`, join(directory, path));
    }
  }
  return (pathname) => {
    const found = files.get(pathname);
    const page = found ?? files.get("/index.html");
    if (!page) return new Response("The console has not been built.\n", { status: 503 });
    // A missing asset is missing; any other path is a page the app draws.
    if (!found && pathname.startsWith("/_app/"))
      return new Response("Not found\n", { status: 404 });
    return new Response(Bun.file(page), {
      headers: {
        ...HEADERS,
        "cache-control":
          found && pathname.startsWith("/_app/immutable/")
            ? "public, max-age=31536000, immutable"
            : "no-cache",
      },
    });
  };
}
