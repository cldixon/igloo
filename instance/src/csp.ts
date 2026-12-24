import { isLoopback } from "@igloo/platform";
import { createHash } from "node:crypto";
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

/** On every page and file of the console. */
export const pageHeaders = (html: string, settings: Pick<Settings, "publicUrl" | "bucket">) => ({
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": contentSecurityPolicy(html, settings),
});
