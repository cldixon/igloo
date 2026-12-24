/**
 * The instance's settings: environment variables and nothing else
 * (docs/spec/format.md, section 7). Everything is checked once, at start, and
 * every problem is reported at the same time, by variable name. Values are
 * never repeated in a message: some of them are secrets.
 */
import { isDid } from "@igloo/lexicon";
import { isLoopback } from "@igloo/platform";
import { MAX_MANIFEST_BYTES } from "@igloo/lexicon";
import type { Connection } from "@igloo/storage";

export type Env = Record<string, string | undefined>;

export type Settings = {
  /** This instance's origin, without a trailing slash. */
  publicUrl: string;
  secret: string;
  setupCode?: string;
  dataDir: string;
  port: number;
  mode: "single" | "multi";
  /** Whether accounts that aren't admins may upload and publish. Always true in single mode. */
  uploads: boolean;
  adminDids: ReadonlySet<string>;
  /** Limits for accounts that aren't admins, in multi mode. */
  quotaBytes: number;
  maxFileBytes: number;
  /** The largest manifest this server has the memory for. */
  maxManifestBytes: number;
  /** The bucket. In multi mode each account gets a folder inside this root. */
  bucket: Omit<Connection, "id" | "owner">;
  linkSeconds: number;
  stream: boolean;
  /** Absent: don't notify a main site. */
  mainSite?: string;
  /** For test networks: where DIDs and handles are looked up. */
  plcUrl?: string;
  handleResolver?: string;
  /** Origins this server may call although they are on a private network. */
  trustedOrigins: string[];
  /** Header a trusted proxy puts the caller's address in. Absent: use the socket's. */
  clientIpHeader?: string;
};

export class SettingsError extends Error {
  override readonly name = "SettingsError";
  constructor(readonly problems: string[]) {
    super(`This instance can't start:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

const GIB = 1024 ** 3;

/** Where the bucket is. Throws, naming the setting, when that can't be told. */
export type BucketReader = (env: Env) => Promise<Settings["bucket"]>;

export async function readSettings(env: Env, readBucket: BucketReader): Promise<Settings> {
  const problems: string[] = [];
  const text = (name: string) => env[name]?.trim() || undefined;
  /** Run a check, noting its problem instead of stopping at the first one. */
  const check = <T>(fallback: T, read: () => T): T => {
    try {
      return read();
    } catch (error) {
      problems.push((error as Error).message);
      return fallback;
    }
  };
  const origin = (name: string, value: string | undefined) => {
    if (value === undefined) return undefined;
    const url = URL.canParse(value) ? new URL(value) : null;
    const ok =
      url &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(value))) &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !url.username;
    if (!ok) throw new Error(`${name} must be an https origin with no path`);
    return url.origin;
  };
  const integer = (name: string, fallback: number, min: number, max: number) => {
    const value = text(name);
    if (value === undefined) return fallback;
    const n = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!(n >= min && n <= max)) {
      throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    }
    return n;
  };
  const flag = (name: string) => {
    const value = text(name);
    if (value === undefined || value === "0" || value === "false") return false;
    if (value === "1" || value === "true") return true;
    throw new Error(`${name} must be 1 or 0`);
  };
  const choice = <T extends string>(name: string, options: [T, ...T[]]): T => {
    const value = text(name) ?? options[0];
    if (options.includes(value as T)) return value as T;
    throw new Error(`${name} must be ${options.join(" or ")}`);
  };

  const publicUrl = check("", () => {
    const value = origin("IGLOO_PUBLIC_URL", text("IGLOO_PUBLIC_URL"));
    if (!value) throw new Error("IGLOO_PUBLIC_URL is not set (e.g. https://data.example.com)");
    // AT Protocol sign-in sends browsers back to 127.0.0.1, never localhost,
    // and a cookie set on one isn't sent to the other.
    if (isLoopback(value) && new URL(value).hostname !== "127.0.0.1") {
      throw new Error("IGLOO_PUBLIC_URL must use 127.0.0.1 for a local instance");
    }
    return value;
  });
  const secret = env.IGLOO_SECRET ?? "";
  if (secret.length < 32) {
    problems.push(
      `IGLOO_SECRET ${secret ? "is too short" : "is not set"}: it must be at least 32 random characters (try: openssl rand -hex 32)`,
    );
  }
  const setupCode = text("IGLOO_SETUP_CODE");
  if (setupCode !== undefined && setupCode.length < 8) {
    problems.push("IGLOO_SETUP_CODE must be at least 8 characters, or unset to have one generated");
  }
  const mode = check("single" as const, () => choice("IGLOO_MODE", ["single", "multi"]));
  const uploads = check("off" as const, () => choice("IGLOO_UPLOADS", ["off", "on"]));
  const admins = (text("IGLOO_ADMIN_DIDS") ?? "").split(",").flatMap((d) => d.trim() || []);
  if (admins.some((did) => !isDid(did))) {
    problems.push("IGLOO_ADMIN_DIDS must be DIDs separated by commas");
  }

  let bucket: Settings["bucket"] = { bucket: "", region: "", readOnly: false };
  try {
    bucket = await readBucket(env);
  } catch (error) {
    problems.push((error as Error).message);
  }

  const settings: Settings = {
    publicUrl,
    secret,
    setupCode,
    dataDir: text("IGLOO_DATA_DIR") ?? "/data",
    port: check(8080, () => integer("PORT", 8080, 0, 65535)),
    mode,
    uploads: mode === "single" || uploads === "on",
    adminDids: new Set(admins),
    quotaBytes: check(0, () => integer("IGLOO_QUOTA_BYTES", 10 * GIB, 0, Number.MAX_SAFE_INTEGER)),
    maxFileBytes: check(0, () =>
      integer("IGLOO_MAX_FILE_BYTES", 5 * GIB, 0, Number.MAX_SAFE_INTEGER),
    ),
    bucket,
    maxManifestBytes: MAX_MANIFEST_BYTES,
    linkSeconds: check(300, () => integer("IGLOO_LINK_SECONDS", 300, 1, 3600)),
    stream: check(false, () => flag("IGLOO_STREAM")),
    // Unset means the default; set but empty turns notifying off.
    mainSite: check(undefined, () =>
      env.IGLOO_MAIN_SITE === undefined
        ? "https://igloo.cldixon.dev"
        : origin("IGLOO_MAIN_SITE", text("IGLOO_MAIN_SITE")),
    ),
    plcUrl: check(undefined, () => origin("IGLOO_PLC_URL", text("IGLOO_PLC_URL"))),
    handleResolver: check(undefined, () =>
      origin("IGLOO_HANDLE_RESOLVER", text("IGLOO_HANDLE_RESOLVER")),
    ),
    trustedOrigins: check([], () =>
      (text("IGLOO_TRUSTED_ORIGINS") ?? "")
        .split(",")
        .flatMap((value) => origin("IGLOO_TRUSTED_ORIGINS", value.trim() || undefined) ?? []),
    ),
    clientIpHeader: check(undefined, () => {
      // Railway's edge sets x-real-ip itself, so a client can't forge it there.
      const name =
        text("IGLOO_CLIENT_IP_HEADER") ?? (text("RAILWAY_ENVIRONMENT_ID") && "x-real-ip");
      if (name && !/^[\w-]+$/.test(name)) {
        throw new Error("IGLOO_CLIENT_IP_HEADER must be the name of a header");
      }
      return name?.toLowerCase();
    }),
  };
  if (problems.length > 0) throw new SettingsError(problems);
  return settings;
}
