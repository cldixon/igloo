import type { CorsRule, Store } from "./store.ts";
import { CHECK_FOLDER } from "./keys.ts";

export const uploadRule = (origin: string): CorsRule => ({
  AllowedOrigins: [origin],
  AllowedMethods: ["GET", "HEAD", "PUT"],
  AllowedHeaders: ["*"],
  ExposeHeaders: ["ETag"],
  MaxAgeSeconds: 3600,
});

/**
 * Let pages at `origin` upload straight to a writable bucket. A bucket with no
 * CORS rules gets one if `set`; someone's own rules are never replaced. Answers
 * the rule the owner has to add, when there is one. Never throws: many keys may
 * not see a bucket's settings, and everything but uploading from a page works.
 */
export async function allowUploads(
  store: Store,
  origin: string,
  set: boolean,
): Promise<CorsRule | undefined> {
  const rule = uploadRule(origin);
  try {
    if (await uploadsAllowed(store, origin)) return undefined;
    if ((await store.hasCorsRules()) !== false) return rule;
    if (set) await store.setCorsRule(rule);
    return undefined;
  } catch {
    return rule;
  }
}

/** Ask the way a browser does before it uploads. Needs no permission, and sends nothing. */
async function uploadsAllowed(store: Store, origin: string): Promise<boolean> {
  const url = await store.signPut(`${CHECK_FOLDER}write-test`, 0, 60);
  const res = await fetch(url, {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "PUT",
      "access-control-request-headers": "content-type",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  await res.body?.cancel();
  const allowed = res.headers.get("access-control-allow-origin");
  const methods = res.headers.get("access-control-allow-methods") ?? "";
  return res.ok && (allowed === "*" || allowed === origin) && /\*|\bPUT\b/i.test(methods);
}
