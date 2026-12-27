/** The console's built pages. Only files found at start are served. */
import type { SqlDatabase } from "@igloo/platform";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PageMeta = { title: string; description?: string };

/**
 * What the pages may load. Text in them comes from buckets, so if some of it
 * were ever taken for markup, this keeps it from running.
 */
export function contentSecurityPolicy(html: string, httpBuckets: string[]): string {
  // The page's own start-up script is inline. Its hash allows it and no other.
  const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
    ([, code]) => `'sha256-${createHash("sha256").update(code!).digest("base64")}'`,
  );
  return [
    "default-src 'self'",
    // The query panel loads DuckDB-WASM, pinned, from jsDelivr.
    ["script-src 'self' 'wasm-unsafe-eval' blob: https://cdn.jsdelivr.net", ...inline].join(" "),
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    // Uploads go straight to a bucket.
    ["connect-src 'self' https:", ...httpBuckets].join(" "),
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

export class Pages {
  private readonly files = new Map<string, string>();
  private readonly index?: string;

  constructor(
    directory: string,
    private readonly db: SqlDatabase,
  ) {
    if (!existsSync(join(directory, "index.html"))) return;
    this.index = readFileSync(join(directory, "index.html"), "utf8");
    for (const path of new Bun.Glob("**/*").scanSync({ cwd: directory, onlyFiles: true })) {
      if (path !== "index.html") this.files.set(`/${path}`, join(directory, path));
    }
  }

  /** One of the pages' own files. Undefined when the address isn't one. */
  asset(pathname: string): Response | undefined {
    const file = this.files.get(pathname);
    if (file) {
      return new Response(Bun.file(file), {
        headers: {
          "x-content-type-options": "nosniff",
          "cache-control": pathname.startsWith("/_app/immutable/")
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        },
      });
    }
    return pathname.startsWith("/_app/") ? new Response("Not found\n", { status: 404 }) : undefined;
  }

  /** The app itself, which draws the page for whatever address it is at. */
  async page(status: 200 | 404, meta?: PageMeta): Promise<Response> {
    if (this.index === undefined) {
      return new Response("Igloo is running, but its pages haven't been built.\n", {
        status: status === 200 ? 503 : status,
      });
    }
    const { results } = await this.db
      .prepare(
        "SELECT endpoint, bucket FROM buckets WHERE access = 'write' AND endpoint LIKE 'http:%'",
      )
      .all<{ endpoint: string; bucket: string }>();
    const http = results.flatMap(({ endpoint, bucket }) => {
      const { host } = new URL(endpoint);
      return [`http://${host}`, ...(/^[\w.-]+$/.test(bucket) ? [`http://${bucket}.${host}`] : [])];
    });
    return new Response(meta ? withMeta(this.index, meta) : this.index, {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
        // An address can be a share link, which is a secret.
        "referrer-policy": "same-origin",
        "content-security-policy": contentSecurityPolicy(this.index, http),
      },
    });
  }
}

/** For link previews and search, which don't run the app. */
function withMeta(html: string, { title, description }: PageMeta): string {
  const tags = [
    `<title>${escape(title)}</title>`,
    `<meta property="og:title" content="${escape(title)}" />`,
    ...(description
      ? [
          `<meta name="description" content="${escape(description)}" />`,
          `<meta property="og:description" content="${escape(description)}" />`,
        ]
      : []),
  ].join("\n    ");
  // Replacing with a function: "$&" in someone's title is just text.
  return html
    .replace(/<title>[^<]*<\/title>\s*/, "")
    .replace("</head>", () => `${tags}\n  </head>`);
}

const escape = (text: string) =>
  text.replace(/\s+/g, " ").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
