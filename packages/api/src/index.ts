/**
 * The shapes of `/api/v1` (docs/spec.md, section 4), shared by the server and
 * its pages. The Rust client has its own copy; spec/fixtures/api keeps the two
 * in step. A missing value is absent, never null.
 */
import { z } from "zod";

export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  ...["admin", "api", "mcp", "s", "login", "setup", "connect", "healthz", "assets", "static"],
  ...["robots", "favicon", "docs", "about"],
]);

export const slug = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/,
    "Use 1 to 64 lowercase letters, digits, - and _, starting and ending with a letter or digit",
  )
  .refine((value) => !RESERVED_SLUGS.has(value), "Igloo uses this name itself");

/** A file's path in a dataset: relative, no empty, `.` or `..` segments. */
export const filePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !/[\\\u0000-\u001f\u007f]/.test(path) &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Expected a relative path",
  );

// --- Instance ---------------------------------------------------------------

export type Scope = "read" | "write" | "admin";
export const scope = z.enum(["read", "write", "admin"]);

export type InstanceInfo = {
  igloo: 1;
  /** Igloo's own version. */
  version: string;
  name: string;
  description?: string;
  /** Who is asking. `owner` is a browser session, which may do everything. */
  you:
    | { kind: "anyone" }
    | { kind: "owner" }
    | { kind: "token"; name: string; scope: Scope; datasets: string[] };
};
export const updateInstance = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(500).nullable(),
  })
  .partial();

// --- Datasets ---------------------------------------------------------------

export type Stats = {
  files: number;
  bytes: number;
  /** Distinct formats, most files first. */
  formats: string[];
  /** Counting stopped at the limit, so there are more. */
  partial: boolean;
  lastModified?: string;
  countedAt: string;
};

export type Dataset = {
  slug: string;
  title?: string;
  description?: string;
  license?: string;
  tags: string[];
  public: boolean;
  createdAt: string;
  updatedAt: string;
  /** Absent until the first count is done. */
  stats?: Stats;
  /** Only for callers with `write`. */
  source?: { bucket: string; prefix: string };
  /** Only for callers with `write`: whether files can be uploaded. */
  writable?: boolean;
  /** Only for callers with `write`: why its files can't be listed at the moment. */
  problem?: Problem;
};
export type DatasetDetail = Dataset & {
  /** Markdown. */
  readme?: string;
  readmeFrom?: "igloo" | "bucket";
  /** A share link that shows one file. */
  onlyFile?: string;
};

const meta = z.object({
  title: z.string().trim().max(200),
  description: z.string().trim().max(3000),
  license: z.string().trim().max(100),
  tags: z
    .array(
      z
        .string()
        .max(40)
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    )
    .max(20),
  readme: z.string().refine((text) => new TextEncoder().encode(text).length <= 50_000, "Too long"),
});
export const createDataset = meta.partial().extend({
  slug,
  bucket: z.string().min(1).max(64),
  prefix: z.string().max(1024),
  public: z.boolean().default(false),
});
export type CreateDataset = z.input<typeof createDataset>;
export const updateDataset = z
  .object({
    slug,
    public: z.boolean(),
    title: meta.shape.title.nullable(),
    description: meta.shape.description.nullable(),
    license: meta.shape.license.nullable(),
    tags: meta.shape.tags.nullable(),
    readme: meta.shape.readme.nullable(),
  })
  .partial();
export type UpdateDataset = z.input<typeof updateDataset>;

export type FileEntry = {
  path: string;
  size: number;
  /** From the file's name: parquet, csv, tsv, json, jsonl, arrow. Absent for anything else. */
  format?: string;
  lastModified?: string;
  etag?: string;
};
export type FileList = {
  /** Paths ending in "/". Only when one level was asked for. */
  folders?: string[];
  files: FileEntry[];
  cursor?: string;
};

export type Column = { name: string; type: string };
export type Preview = {
  path: string;
  format: string;
  columns: Column[];
  /** JSON values; big integers, decimals, dates and times are strings. */
  rows: unknown[][];
  /** The whole file's, when the file says. */
  rowCount?: number;
  /** Types were measured on the first rows, not the whole file. */
  sampled: boolean;
};

export const requestUploads = z.object({
  files: z
    .array(z.object({ path: filePath, size: z.number().int().nonnegative() }))
    .min(1)
    .max(1000),
  overwrite: z.boolean().default(false),
});
export type UploadTarget = {
  path: string;
  /** PUT the whole file here. */
  url?: string;
  multipart?: { id: string; partSize: number; parts: { n: number; url: string }[] };
};
export type UploadsResponse = { uploads: UploadTarget[]; expiresAt: string };
export const completeUpload = z.object({
  path: filePath,
  id: z.string().min(1).max(2048),
  parts: z
    .array(z.object({ n: z.number().int().min(1).max(10_000), etag: z.string().min(1).max(200) }))
    .min(1),
});

// --- Share links ------------------------------------------------------------

export type Share = {
  id: string;
  name?: string;
  /** Absent: the whole dataset. */
  path?: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
};
export const createShare = z.object({
  name: z.string().trim().max(100).optional(),
  path: filePath.optional(),
  days: z.number().int().min(1).max(365).default(7),
});
/** `url` is shown this once. */
export type CreatedShare = { share: Share; url: string };

// --- Buckets ----------------------------------------------------------------

export const PROVIDERS = [
  ...(["r2", "s3", "railway", "b2", "tigris", "spaces", "gcs", "minio", "other"] as const),
] as const;
export type Provider = (typeof PROVIDERS)[number];
export type Access = "read" | "write";
export type Delivery = "redirect" | "stream";

export type Bucket = {
  /** Its name in Igloo, like a slug. */
  name: string;
  provider: Provider;
  endpoint?: string;
  region: string;
  bucket: string;
  /** Igloo sees nothing outside this folder of the bucket. "" or ends in "/". */
  prefix: string;
  access: Access;
  delivery: Delivery;
  /** Enough to tell which key it is: the first characters of its ID. */
  keyHint: string;
  /** Set with IGLOO_S3_* or IGLOO_CONFIG, so it can't be changed here. */
  managed: boolean;
  datasets: number;
  createdAt: string;
  lastCheck?: { ok: boolean; at: string; problem?: Problem };
};

export const bucketName = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/, "Use lowercase letters, digits, - and _");
const folder = z
  .string()
  .max(1024)
  .refine((p) => p === "" || (p.endsWith("/") && !p.startsWith("/")), 'A folder ends in "/"');
export const connection = z.object({
  provider: z.enum(PROVIDERS),
  /** As pasted: the check adds a missing scheme and takes a bucket's name out of the path. */
  endpoint: z.string().trim().max(2048).optional(),
  region: z.string().trim().max(64).optional(),
  /** Leave out to be told which ones the key can list. */
  bucket: z.string().trim().max(255).optional(),
  prefix: folder.default(""),
  accessKeyId: z.string().trim().min(1).max(256),
  secretAccessKey: z.string().trim().min(1).max(512),
  access: z.enum(["read", "write"]).default("read"),
});
export type ConnectionInput = z.input<typeof connection>;
export const createBucket = connection.extend({
  name: bucketName,
  bucket: z.string().trim().min(1).max(255),
});
export type CreateBucket = z.input<typeof createBucket>;
export const updateBucket = z
  .object({
    name: bucketName,
    access: z.enum(["read", "write"]),
    delivery: z.enum(["redirect", "stream"]),
    accessKeyId: connection.shape.accessKeyId,
    secretAccessKey: connection.shape.secretAccessKey,
  })
  .partial()
  .refine(
    (b) => (b.accessKeyId === undefined) === (b.secretAccessKey === undefined),
    "Send both halves of the key",
  );

export const CHECK_STEPS = ["reach", "key", "bucket", "list", "read", "write"] as const;
export type CheckStep = (typeof CHECK_STEPS)[number];
export type ProblemCode =
  | "Unreachable"
  | "WrongEndpoint"
  | "BadKeyId"
  | "BadSecret"
  | "NoSuchBucket"
  | "WrongRegion"
  | "NoListPermission"
  | "NoReadPermission"
  | "NoWritePermission"
  | "ClockSkew"
  | "Other";
export type Problem = { code: ProblemCode; message: string; hint?: string };
export type CheckResult = {
  ok: boolean;
  steps: { step: CheckStep; status: "pass" | "fail" | "skip"; problem?: Problem }[];
  /** What the check worked out or corrected. Save with these. */
  use: {
    endpoint?: string;
    region: string;
    delivery: Delivery;
    /** The bucket's name, when it was found in the endpoint. */
    bucket?: string;
  };
  /** When no bucket was named, or it wasn't found, and the key may list them. */
  buckets?: string[];
  /** A writable bucket whose own CORS rules don't let the console upload: the rule to add. */
  corsRule?: object;
};

export type BucketObjects = {
  folders: string[];
  files: { key: string; size: number; format?: string; lastModified?: string }[];
  cursor?: string;
};
export type Suggestion = {
  prefix: string;
  /** A free slug made from the folder's name. */
  slug: string;
  files: number;
  bytes: number;
  formats: string[];
  /** There are more files than were counted. */
  partial: boolean;
  /** Already a dataset. */
  dataset?: string;
};
export type Suggestions = { suggestions: Suggestion[]; partial: boolean };

// --- Signing in -------------------------------------------------------------

export type AuthState = {
  /** No password has been chosen yet. */
  setup: boolean;
  signedIn: boolean;
  passwordFrom: "env" | "stored" | null;
};
const password = z.string().min(10, "Use at least 10 characters").max(1000);
export const setupRequest = z.object({ code: z.string().max(200), password });
export const loginRequest = z.object({ password: z.string().max(1000) });
export const passwordRequest = z.object({ current: z.string().max(1000), password });

export const deviceRequest = z.object({
  client: z.string().trim().min(1).max(100),
  scope: scope.default("admin"),
});
export type DeviceStart = {
  deviceCode: string;
  userCode: string;
  url: string;
  expiresIn: number;
  interval: number;
};
export const deviceTokenRequest = z.object({ deviceCode: z.string().max(200) });
export type DeviceToken = { token: string; info: InstanceInfo };
export type DevicePending = { client: string; scope: Scope; userCode: string; expiresAt: string };
export const deviceAnswer = z.object({
  code: z.string().max(20),
  allow: z.boolean(),
  scope: scope.optional(),
});

export type Token = {
  id: string;
  name: string;
  /** Its first characters. */
  hint: string;
  scope: Scope;
  datasets: string[];
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
};
export const createToken = z
  .object({
    name: z.string().trim().min(1).max(100),
    scope,
    datasets: z
      .array(slug)
      .min(1)
      .max(100)
      .or(z.tuple([z.literal("*")]))
      .default(["*"]),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((t) => t.scope !== "admin" || t.datasets[0] === "*", "An admin token covers everything");
/** `secret` is shown this once. */
export type CreatedToken = { token: Token; secret: string };

// --- Errors -----------------------------------------------------------------

export const ERROR_CODES = [
  ...(["InvalidRequest", "SignInNeeded", "InvalidToken", "WrongPassword", "WrongCode"] as const),
  ...(["AlreadySetUp", "SetByEnvironment", "NotAllowed", "BadOrigin", "NotFound"] as const),
  ...(["NameTaken", "InUse", "ReadOnly", "FileExists", "NotATable", "TooLarge"] as const),
  ...(["RateLimited", "Denied", "Expired", "CheckFailed", "StorageFailed", "Failed"] as const),
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export type ApiErrorBody = {
  error: ErrorCode;
  message: string;
  hint?: string;
  /** With CheckFailed. */
  check?: CheckResult;
};
