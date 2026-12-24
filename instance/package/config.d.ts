/** An igloo instance's settings, as igloo.config.json holds them. */
export type IglooConfig = {
  /** Worker name. */
  worker: string;
  /** R2 bucket that holds the data files. */
  bucket: string;
  /** Custom domain on a zone in your account. Without one, workers.dev serves the instance. */
  domain?: string | null;
  /** The main site this instance tells about public datasets. Null: none. */
  mainSite?: string | null;
  /** Where the bucket itself is public. Nothing on the instance can then be private. */
  bucketUrl?: string | null;
};

/**
 * The instance Worker's cf config, from the igloo.config.json in `dir`.
 * Use as the default export of cloudflare.config.ts:
 *
 *   export default defineIgloo({ dir: import.meta.dirname });
 */
export function defineIgloo(options: { dir: string; entrypoint?: string }): unknown;

export function loadIglooConfig(dir: string, options?: { allowDefaults?: boolean }): IglooConfig;
