/**
 * An instance's settings on Cloudflare. The Worker's variables and secrets have
 * the same names as a container's (docs/spec/format.md, section 7); what a
 * Worker has as bindings, or can tell by itself, needs no setting.
 */
import { isLoopback } from "@igloo/platform";
import type { R2BucketLike } from "@igloo/storage/r2";
import { readSettings, type BucketReader, type Settings } from "../settings.ts";

/** What cloudflare.config.ts (`defineIgloo`) and the `igloo` command give the Worker. */
export type WorkerEnv = {
  /** An `R2Bucket`, whose overloaded get() TypeScript can't match with this. */
  BUCKET: R2BucketLike;
  INSTANCE: DurableObjectNamespace;
  ASSETS: Fetcher;
  /** Left out in local mode, where there is none. */
  AI?: Ai;
  IGLOO_BUCKET: string;
  /** Unset on workers.dev, where the address is only known from requests. */
  IGLOO_PUBLIC_URL?: string;
  IGLOO_SECRET?: string;
  IGLOO_SETUP_CODE?: string;
  IGLOO_MAIN_SITE?: string;
  IGLOO_AI_KEY?: string;
} & Record<string, unknown>;

/** A Durable Object has 128 MB in all, and a manifest takes several times its size to read. */
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/**
 * The address to use in links, records and sign-in. Only this Worker's own
 * routes lead to it, so a request's host is one of them.
 */
export function publicUrlFor(env: WorkerEnv, request: Request): string {
  if (env.IGLOO_PUBLIC_URL) return env.IGLOO_PUBLIC_URL;
  const { origin, host } = new URL(request.url);
  return isLoopback(origin) ? origin : `https://${host}`;
}

const r2Bucket: BucketReader = async (env) => {
  const bucket = env.IGLOO_BUCKET;
  if (!bucket) throw new Error("IGLOO_BUCKET is not set");
  const publicUrl = env.IGLOO_BUCKET_PUBLIC_URL?.trim().replace(/\/+$/, "") || undefined;
  if (publicUrl && !URL.canParse(publicUrl)) {
    throw new Error("IGLOO_BUCKET_PUBLIC_URL must be an address");
  }
  return { provider: "r2", bucket, region: "auto", publicUrl, readOnly: false };
};

export async function workerSettings(env: WorkerEnv, publicUrl: string): Promise<Settings> {
  const variables = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const settings = await readSettings(
    {
      // Set by Cloudflare itself on every request, so a visitor can't choose it.
      IGLOO_CLIENT_IP_HEADER: "cf-connecting-ip",
      ...variables,
      IGLOO_PUBLIC_URL: publicUrl,
    },
    r2Bucket,
  );
  return { ...settings, maxManifestBytes: MAX_MANIFEST_BYTES };
}

/** What a visitor sees until `igloo deploy` has set the Worker's secret. */
export const notReady = () =>
  new Response(
    "This igloo instance has no IGLOO_SECRET yet. Run `bun run deploy` in its folder to set it.\n",
    { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "60" } },
  );
