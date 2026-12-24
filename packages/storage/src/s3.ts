/**
 * Buckets reached through S3's API. Apart from the package index, so that a
 * Worker, which has its bucket as a binding, doesn't carry the AWS SDK.
 */
import { staticConnections } from "./connections.ts";
import { defaultCredentials, staticCredentials, type CredentialSource } from "./credentials.ts";
import {
  createStorage,
  SINGLE_CONNECTION_ID,
  type ConnectionOpener,
  type Storage,
} from "./storage.ts";
import { openConnection } from "./store.ts";

export * from "./credentials.ts";

/** Opens a connection with the credential that belongs to it. */
export const s3Opener =
  (credentials: CredentialSource): ConnectionOpener =>
  async (connection) =>
    openConnection(connection, await credentials.forConnection(connection));

/**
 * Storage for a single-owner instance, from its IGLOO_S3_* settings
 * (docs/spec/format.md, section 7). Throws, naming the variable, when they
 * don't add up.
 */
export function fromEnv(env: Record<string, string | undefined>, ownerDid: string): Storage {
  if (!ownerDid.startsWith("did:")) throw new Error("fromEnv needs the owner's DID");
  const value = (name: string) => env[`IGLOO_S3_${name}`]?.trim() || undefined;

  const bucket = value("BUCKET");
  if (!bucket) throw new Error("IGLOO_S3_BUCKET is not set");
  const endpoint = url("ENDPOINT", value("ENDPOINT"));
  const region =
    value("REGION") ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? (endpoint && "auto");
  if (!region) throw new Error("IGLOO_S3_REGION is not set");
  const accessKeyId = value("ACCESS_KEY_ID");
  const secretAccessKey = value("SECRET_ACCESS_KEY");
  if (!accessKeyId !== !secretAccessKey) {
    throw new Error("Set both IGLOO_S3_ACCESS_KEY_ID and IGLOO_S3_SECRET_ACCESS_KEY, or neither");
  }

  return createStorage(
    staticConnections([
      {
        id: SINGLE_CONNECTION_ID,
        owner: ownerDid,
        bucket,
        prefix: value("PREFIX"),
        endpoint,
        region,
        forcePathStyle: flag("FORCE_PATH_STYLE", value("FORCE_PATH_STYLE")),
        publicUrl: url("PUBLIC_URL", value("PUBLIC_URL")),
        readOnly: flag("READ_ONLY", value("READ_ONLY")),
      },
    ]),
    accessKeyId && secretAccessKey
      ? s3Opener(staticCredentials({ [SINGLE_CONNECTION_ID]: { accessKeyId, secretAccessKey } }))
      : s3Opener(defaultCredentials()),
  );
}

/** Strict, so that a typo in IGLOO_S3_READ_ONLY can't quietly allow writes. */
function flag(name: string, value: string | undefined): boolean {
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error(`IGLOO_S3_${name} must be 1 or 0`);
}

function url(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    throw new Error(`IGLOO_S3_${name} must be an http(s) URL`);
  }
  return value.replace(/\/+$/, "");
}
