import { bindings, defineConfig, exports } from "cf/config";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * What makes one instance on Cloudflare different from another. The code is
 * the same for everyone; these settings are each owner's, so they live in the
 * igloo.config.json that `igloo setup` writes, never in the source. An
 * instance's name and description aren't here: its console sets those.
 */
export type IglooConfig = {
  /** Worker name. */
  worker: string;
  /** R2 bucket that holds the data files. */
  bucket: string;
  /** Custom domain on a zone in your account. Without one, workers.dev serves the instance. */
  domain?: string | null;
  /** The main site this instance tells about public datasets. Null: none. */
  mainSite?: string | null;
  /**
   * Where the bucket itself is public, such as an R2 custom domain. Files then
   * come from there, and nothing on this instance can be private.
   */
  bucketUrl?: string | null;
};

export const CONFIG_FILE = "igloo.config.json";

export const DEFAULTS = { worker: "igloo-instance", bucket: "igloo-data" } as const;

/** Environment variables that override the file, for CI. */
const ENV: Record<keyof IglooConfig, string> = {
  worker: "IGLOO_WORKER",
  bucket: "IGLOO_BUCKET",
  domain: "IGLOO_DOMAIN",
  mainSite: "IGLOO_MAIN_SITE",
  bucketUrl: "IGLOO_BUCKET_PUBLIC_URL",
};

/** The config file's path: igloo.config.json, or the file `IGLOO_CONFIG` names. */
export function configPath(dir: string): string {
  const named = process.env.IGLOO_CONFIG;
  return named ? (isAbsolute(named) ? named : join(dir, named)) : join(dir, CONFIG_FILE);
}

/** Read the config file, or null if there isn't one. */
export function readConfigFile(dir: string): Partial<IglooConfig> | null {
  const path = configPath(dir);
  if (!existsSync(path)) {
    if (process.env.IGLOO_CONFIG && !process.env.IGLOO_SETUP) {
      throw new Error(`IGLOO_CONFIG points at ${path}, which doesn't exist`);
    }
    return null;
  }
  const all = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  // Version 0.1 had more settings. They mean nothing now, and do no harm.
  return Object.fromEntries(Object.entries(all).filter(([key]) => key in ENV));
}

/**
 * The instance's settings: the config file, then environment overrides.
 *
 * Without either, this throws unless `allowDefaults` is set (local dev and
 * type generation). A deploy that silently fell back to defaults would bind a
 * different bucket and drop the custom domain from a running instance.
 */
export function loadIglooConfig(dir: string, { allowDefaults = false } = {}): IglooConfig {
  const file = readConfigFile(dir);
  const env: Record<string, string | null> = {};
  for (const [key, name] of Object.entries(ENV)) {
    const value = process.env[name];
    if (value !== undefined) env[key] = value || null;
  }
  // `igloo setup` runs cf commands before the file exists, and cf evaluates
  // this config for every command run in the folder.
  if (!file && !env.bucket && !allowDefaults && !process.env.IGLOO_SETUP) {
    throw new Error(
      `No ${CONFIG_FILE} in ${dir}. Run \`bun run setup\` to create one, ` +
        `or set IGLOO_BUCKET (and IGLOO_DOMAIN, IGLOO_WORKER) in the environment.`,
    );
  }
  const config = { ...DEFAULTS, ...file, ...env } as IglooConfig;
  if (!config.worker || !config.bucket) {
    throw new Error(`${CONFIG_FILE} needs a worker and a bucket`);
  }
  if (config.domain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(config.domain)) {
    throw new Error(`"domain" in ${CONFIG_FILE} must be a host name, like data.example.com`);
  }
  return config;
}

/**
 * The instance Worker's cf config, built from the owner's settings in `dir`.
 * The repo's own instance passes its source entrypoint; the published package
 * defaults to the prebuilt bundle it ships.
 *
 * `--mode local` (`igloo dev --local`) swaps the real bucket for a simulated
 * one and needs no config file.
 */
export function defineIgloo({ dir, entrypoint }: { dir: string; entrypoint?: string }) {
  return defineConfig(({ mode }) => {
    const local = mode === "local";
    const dev = process.argv.includes("dev");
    const igloo = loadIglooConfig(dir, {
      allowDefaults: local || process.argv.includes("types"),
    });
    const domain = igloo.domain || null;

    return {
      worker: {
        name: igloo.worker,
        compatibilityDate: "2026-09-08",
        compatibilityFlags: [
          "nodejs_compat",
          // The self-test calls the instance at its own address, as anyone would.
          "global_fetch_strictly_public",
        ],
        entrypoint: entrypoint ?? join(import.meta.dirname, "worker", "worker.js"),
        observability: { enabled: true },

        // The zone must be on your own Cloudflare account. Without a domain,
        // workers.dev is the only route the Worker has, so it is turned on.
        ...(domain && { domains: [domain] }),
        workersDev: !domain,
        // A preview would share this instance's bucket and database.
        previewUrls: false,

        exports: {
          // One instance, holding the console, the gate and their SQLite database.
          InstanceServer: exports.durableObject({ storage: "sqlite" }),
        },

        // The console's pages (directory set in wrangler.config.ts). The Worker
        // sends all but the hashed files, to add their security headers.
        assets: {
          htmlHandling: "none",
          notFoundHandling: "none",
          runWorkerFirst: ["/*", "!/_app/immutable/*"],
        },

        env: {
          BUCKET: bindings.r2({ name: igloo.bucket, dev: { remote: !local } }),
          INSTANCE: bindings.durableObject({ worker: igloo.worker, exportName: "InstanceServer" }),
          ASSETS: bindings.assets(),
          IGLOO_BUCKET: bindings.text(igloo.bucket),
          // In dev the address is the one the browser uses.
          ...(domain && !dev && { IGLOO_PUBLIC_URL: bindings.text(`https://${domain}`) }),
          ...(igloo.mainSite !== undefined && {
            IGLOO_MAIN_SITE: bindings.text(igloo.mainSite ?? ""),
          }),
          ...(igloo.bucketUrl && { IGLOO_BUCKET_PUBLIC_URL: bindings.text(igloo.bucketUrl) }),
          // Only so that `igloo dev` runs without setting anything up.
          ...(dev && {
            IGLOO_SECRET: bindings.text("only for igloo dev, on this computer"),
            IGLOO_SETUP_CODE: bindings.text("igloo-dev"),
          }),
          // Drafts descriptions for the owner to review. It always runs
          // remotely, so local mode leaves it out.
          ...(!local && { AI: bindings.ai() }),
        },
      },
    };
  });
}
