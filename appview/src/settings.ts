/**
 * The main site's settings. They come only from environment variables
 * (docs/spec/format.md, section 7); there is no config file.
 */
import { COLLECTIONS, isDid } from "@igloo/lexicon";
import { isLoopback } from "@igloo/platform";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };

export const SOFTWARE_VERSION: string = packageJson.version;

export type JetstreamSettings = {
  enabled: boolean;
  url: string;
  /** The only collections asked for, and the only ones tolerated. */
  collections: readonly string[];
  /** Sustained ceiling on what arrives, in KB per second. */
  maxKbps: number;
};

export type Settings = {
  /** The site's origin, without a trailing slash. */
  publicUrl: string;
  secret: string;
  dataDir: string;
  port: number;
  adminDids: ReadonlySet<string>;
  reportEmail: string | null;
  jetstream: JetstreamSettings;
  plcUrl: string;
  /** Asked for handles instead of DNS, for networks that aren't in it. */
  handleResolver: string | null;
  /** Asked once a day which repos hold igloo records. Null: only known owners are walked. */
  relayUrl: string | null;
  /** Development only: allow PDSes and locations on this machine. */
  allowLoopback: boolean;
  /** Header a trusted proxy puts the client's address in. Null: use the socket's. */
  clientIpHeader: string | null;
  limits: Limits;
};

export type Limits = { datasetsPerOwner: number; versionsPerOwner: number };

/**
 * The endpoint that can leave out identity and account events. The older
 * `/subscribe` sends the whole network's to everyone: 14 GB a month.
 */
export const DEFAULT_JETSTREAM_URL =
  "wss://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents";

type Env = Record<string, string | undefined>;

export class SettingsError extends Error {
  override readonly name = "SettingsError";
}

export function readSettings(env: Env): Settings {
  const get = (name: string) => env[name]?.trim() || undefined;
  const required = (name: string) => {
    const value = get(name);
    if (!value) throw new SettingsError(`${name} is required`);
    return value;
  };
  const number = (name: string, fallback: number, min: number, max: number) => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new SettingsError(`${name} must be a number from ${min} to ${max}`);
    }
    return value;
  };
  const whole = (name: string, fallback: number, min: number, max: number) =>
    Math.floor(number(name, fallback, min, max));

  const publicUrl = origin("IGLOO_PUBLIC_URL", required("IGLOO_PUBLIC_URL"));
  if (!publicUrl.startsWith("https:") && !isLoopback(publicUrl)) {
    throw new SettingsError("IGLOO_PUBLIC_URL must be an https origin");
  }
  const secret = required("IGLOO_SECRET");
  if (secret.length < 32) throw new SettingsError("IGLOO_SECRET must be at least 32 characters");

  const adminDids = (get("IGLOO_ADMIN_DIDS") ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  for (const did of adminDids) {
    if (!isDid(did)) throw new SettingsError(`IGLOO_ADMIN_DIDS: ${did} is not a DID`);
  }

  const resolver = get("IGLOO_HANDLE_RESOLVER");
  const relay = env.IGLOO_RELAY_URL === undefined ? undefined : env.IGLOO_RELAY_URL.trim();
  return {
    publicUrl,
    secret,
    dataDir: get("IGLOO_DATA_DIR") ?? "/data",
    port: whole("PORT", 8080, 0, 65535),
    adminDids: new Set(adminDids),
    reportEmail: get("IGLOO_REPORT_EMAIL") ?? null,
    jetstream: {
      // Anything but a deliberate "on" leaves it off, so copies never connect.
      enabled: get("IGLOO_JETSTREAM") === "on",
      url: get("IGLOO_JETSTREAM_URL") ?? DEFAULT_JETSTREAM_URL,
      collections: COLLECTIONS,
      maxKbps: number("IGLOO_JETSTREAM_MAX_KBPS", 16, 0.1, 10_000),
    },
    plcUrl: origin("IGLOO_PLC_URL", get("IGLOO_PLC_URL") ?? "https://plc.directory"),
    handleResolver: resolver ? origin("IGLOO_HANDLE_RESOLVER", resolver) : null,
    relayUrl:
      relay === ""
        ? null
        : origin("IGLOO_RELAY_URL", relay ?? "https://relay1.us-east.bsky.network"),
    allowLoopback: get("IGLOO_ALLOW_LOOPBACK") === "1",
    // Railway's edge sets x-real-ip itself, so a client can't forge it there.
    clientIpHeader:
      get("IGLOO_CLIENT_IP_HEADER")?.toLowerCase() ??
      (get("RAILWAY_ENVIRONMENT_ID") ? "x-real-ip" : null),
    limits: {
      datasetsPerOwner: whole("IGLOO_MAX_DATASETS_PER_OWNER", 200, 1, 100_000),
      versionsPerOwner: whole("IGLOO_MAX_VERSIONS_PER_OWNER", 2000, 1, 1_000_000),
    },
  };
}

export const databasePath = (settings: Settings) => join(settings.dataDir, "main-site.sqlite");

function origin(name: string, value: string): string {
  if (!URL.canParse(value)) throw new SettingsError(`${name} must be a URL`);
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.pathname !== "/" || url.search || url.username) {
    throw new SettingsError(`${name} must be an origin with no path`);
  }
  return url.origin;
}
