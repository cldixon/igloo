/**
 * A real AT Protocol personal data server, with Spaces, for testing a deployed
 * Igloo with throwaway accounts. Not for anyone's real account.
 *
 * Settings are the official PDS's own environment variables. This only fills in
 * the ones a test server wants, and says which required ones are missing.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const fallback = (name, value) => {
  if (!env[name] && value) env[name] = value;
};

fallback("PDS_PORT", env.PORT ?? "8080");
fallback("PDS_HOSTNAME", env.RAILWAY_PUBLIC_DOMAIN);
fallback("PDS_DATA_DIRECTORY", "/data");
fallback("PDS_BLOBSTORE_DISK_LOCATION", join(env.PDS_DATA_DIRECTORY, "blobs"));
fallback("PDS_BLOBSTORE_DISK_TMP_LOCATION", join(env.PDS_DATA_DIRECTORY, "blobs-tmp"));
fallback("PDS_DID_PLC_URL", "https://plc.directory");
fallback("PDS_SERVICE_NAME", "Igloo test server");
// Accounts can be made without an invite. Set it to 1 once you have yours.
fallback("PDS_INVITE_REQUIRED", "0");
fallback("PDS_RATE_LIMITS_ENABLED", "1");
fallback("LOG_ENABLED", "1");
fallback("LOG_LEVEL", "warn");
// Left out on purpose: PDS_CRAWLERS (no relay is told about these accounts),
// PDS_EMAIL_* (no email) and PDS_BSKY_APP_VIEW_* (no Bluesky timeline).

const isKey = (value) => /^[0-9a-f]{64}$/.test(value ?? "");
const problems = [
  !env.PDS_HOSTNAME && "PDS_HOSTNAME is not set: this server's public host name, without https://",
  /[:/]/.test(env.PDS_HOSTNAME ?? "") && "PDS_HOSTNAME must be a host name only",
  (env.PDS_JWT_SECRET ?? "").length < 32 &&
    "PDS_JWT_SECRET must be at least 32 random characters (openssl rand -hex 32)",
  (env.PDS_ADMIN_PASSWORD ?? "").length < 16 &&
    "PDS_ADMIN_PASSWORD must be at least 16 random characters (openssl rand -hex 16)",
  !isKey(env.PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX) &&
    "PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX must be 64 hex characters (openssl rand -hex 32)",
].filter(Boolean);
if (problems.length > 0) {
  console.error(`This server can't start:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}

mkdirSync(env.PDS_BLOBSTORE_DISK_LOCATION, { recursive: true });
mkdirSync(env.PDS_BLOBSTORE_DISK_TMP_LOCATION, { recursive: true });

// After the settings: the logger reads its own when it loads.
const { PDS } = await import("@atproto/pds");
await PDS.run({
  onStarted: () => console.log(`Test PDS for ${env.PDS_HOSTNAME} on port ${env.PDS_PORT}`),
});
