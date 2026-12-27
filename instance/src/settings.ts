/**
 * The instance's settings: environment variables (docs/spec.md, section 6), all
 * optional. They are checked once, at start, and every problem is reported at
 * the same time by variable name. Values are never repeated: some are secrets.
 */
import { generateToken } from "@igloo/platform";
import { providerOf } from "@igloo/storage";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BUCKET, folderOf, readConfig, type ManagedBucket } from "./config.ts";

export type Env = Record<string, string | undefined>;

export type Settings = {
  /** This instance's origin. Absent: the address each request came to. */
  publicUrl?: string;
  /** Encrypts bucket keys. Absent: kept in the data directory. */
  secret?: string;
  password?: string;
  setupCode?: string;
  /** From IGLOO_CONFIG, and the one called `default` from IGLOO_S3_*. */
  buckets: ManagedBucket[];
  dataDir: string;
  port: number;
  /** The header a trusted proxy puts the caller's address in. Absent: use the socket's. */
  clientIpHeader?: string;
};

export class SettingsError extends Error {
  override readonly name = "SettingsError";
  constructor(readonly problems: string[]) {
    super(`Igloo can't start:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

export function readSettings(env: Env): Settings {
  const problems: string[] = [];
  const text = (name: string) => env[name]?.trim() || undefined;
  const atLeast = (name: string, length: number, hint: string) => {
    const value = text(name);
    if (value !== undefined && value.length < length) {
      problems.push(`${name} must be at least ${length} characters${hint}`);
    }
    return value;
  };

  const domain = text("RAILWAY_PUBLIC_DOMAIN");
  const address = text("IGLOO_PUBLIC_URL") ?? (domain && `https://${domain}`);
  let publicUrl: string | undefined;
  if (address) {
    const url = URL.canParse(address) ? new URL(address) : null;
    if (url && /^https?:$/.test(url.protocol) && url.pathname === "/" && !url.search && !url.hash) {
      publicUrl = url.origin;
    } else {
      problems.push(
        "IGLOO_PUBLIC_URL must be an address with no path, such as https://data.example.com",
      );
    }
  }

  const port = text("PORT") ?? "8080";
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) problems.push("PORT must be a port number");

  // Railway's edge sets x-real-ip itself, so a caller can't forge it there.
  const clientIpHeader =
    text("IGLOO_CLIENT_IP_HEADER") ?? (text("RAILWAY_ENVIRONMENT_ID") && "x-real-ip");
  if (clientIpHeader && !/^[\w-]+$/.test(clientIpHeader)) {
    problems.push("IGLOO_CLIENT_IP_HEADER must be the name of a header");
  }

  const config = text("IGLOO_CONFIG");
  const settings: Settings = {
    publicUrl,
    secret: atLeast("IGLOO_SECRET", 32, " (try: openssl rand -hex 32), or unset"),
    password: atLeast("IGLOO_PASSWORD", 10, ", or unset to choose one on the setup page"),
    setupCode: atLeast("IGLOO_SETUP_CODE", 8, ", or unset to have one made"),
    buckets: [...readBucket(text, problems), ...(config ? readConfig(config, env, problems) : [])],
    dataDir: text("IGLOO_DATA_DIR") ?? "/data",
    port: Number(port),
    clientIpHeader: clientIpHeader?.toLowerCase(),
  };
  if (problems.length > 0) throw new SettingsError(problems);
  return settings;
}

function readBucket(
  text: (name: string) => string | undefined,
  problems: string[],
): ManagedBucket[] {
  const names = ["ENDPOINT", "REGION", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"] as const;
  const [endpoint, region, bucket, accessKeyId, secretAccessKey] = names.map((name) =>
    text(`IGLOO_S3_${name}`),
  );
  if (!endpoint && !region && !bucket && !accessKeyId && !secretAccessKey) return [];

  const missing = [
    !bucket && "IGLOO_S3_BUCKET",
    !accessKeyId && "IGLOO_S3_ACCESS_KEY_ID",
    !secretAccessKey && "IGLOO_S3_SECRET_ACCESS_KEY",
    !endpoint && !region && "IGLOO_S3_ENDPOINT (or IGLOO_S3_REGION, for Amazon S3)",
  ].filter((name) => name !== false);
  if (missing.length > 0) problems.push(`To connect a bucket, also set ${missing.join(", ")}`);

  const access = text("IGLOO_S3_ACCESS") ?? "read";
  if (access !== "read" && access !== "write") {
    problems.push("IGLOO_S3_ACCESS must be read or write");
  }
  const style = text("IGLOO_S3_FORCE_PATH_STYLE");
  if (style && !["1", "true", "0", "false"].includes(style)) {
    problems.push("IGLOO_S3_FORCE_PATH_STYLE must be 1 or 0");
  }
  return [
    {
      name: DEFAULT_BUCKET,
      provider: providerOf(endpoint),
      endpoint,
      region,
      bucket,
      prefix: folderOf(text("IGLOO_S3_PREFIX")),
      accessKeyId: accessKeyId ?? "",
      secretAccessKey: secretAccessKey ?? "",
      access: access === "write" ? "write" : "read",
      // 0 leaves it to the check, which tries both.
      ...((style === "1" || style === "true") && { pathStyle: true }),
    },
  ];
}

/** IGLOO_SECRET, or one made on the first start and kept beside the database. */
export function secretOf({ secret, dataDir }: Settings): string {
  if (secret) return secret;
  const path = join(dataDir, "secret");
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path, `${generateToken()}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new SettingsError([
        `${dataDir} can't be written to. Mount a volume there that Igloo's user may write, or set IGLOO_DATA_DIR`,
      ]);
    }
  }
  const kept = readFileSync(path, "utf8").trim();
  if (kept.length < 32) {
    throw new SettingsError([`${path} is damaged. Put it back from a backup, or set IGLOO_SECRET`]);
  }
  return kept;
}
