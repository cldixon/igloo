/**
 * Every request and response body in `docs/spec/format.md`, sections 4 to 6:
 * the gate, the instance API for tools, and the main site. Import from
 * `@igloo/lexicon/api`; `spec/fixtures/api/` has one example of each.
 *
 * Fields that may be missing are absent, never null.
 */
import { z } from "zod";
import { formatName, isHandle, isPinned, parseAuthority, parseName } from "./names.ts";
import {
  datasetMeta,
  datasetRecord,
  location,
  locations,
  MAX_LOCATIONS,
  manifestRef,
  versionNote,
  versionRecord,
  versionSummary,
} from "./records.ts";
import {
  blake3Hex,
  count,
  datetime,
  did,
  fileFormat,
  relativePath,
  sha256Hex,
  slug,
  tag,
  versionNumber,
} from "./scalars.ts";

export { notifyRecordInput, type NotifyRecordInput } from "./records.ts";

// Handles come out lowercase, whatever case they were sent in.
const handle = z
  .string()
  .refine(isHandle, "expected a handle")
  .transform((value) => value.toLowerCase());
const handleOrDid = z
  .string()
  .refine((value) => parseAuthority(value) !== null, "expected a handle or a DID")
  .transform((value) => parseAuthority(value)!);
/** Links are usually https, but a bucket on the owner's own machine may not be. */
const linkUrl = z.url({ protocol: /^https?$/ });
const datasetName = z
  .string()
  .refine((value) => parseName(value)?.ref.kind === "latest", "expected <handle or DID>/<dataset>")
  .transform((value) => formatName(parseName(value)!));
const pinned = z.string().refine((value) => {
  const name = parseName(value);
  return name !== null && isPinned(name);
}, "expected a pinned name");

// --- The gate (section 4) ---

/** Larger request bodies get the standard refusal. */
export const MAX_LINKS_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_LINKED_FILES = 10_000;

/** `GET /igloo/v1/info` */
export const gateInfo = z.object({
  igloo: z.literal(1),
  software: z.string(),
  mode: z.enum(["single", "multi"]),
  /** Absent in many-account mode, and until an instance is claimed. */
  owner: did.optional(),
  uploads: z.boolean(),
});

/** `POST /igloo/v1/links` */
export const linksRequest = z.object({
  owner: did,
  dataset: slug,
  /** Default: the latest version. */
  manifest: sha256Hex.optional(),
  /** Another way to choose a version. `manifest` wins if both are sent. */
  version: versionNumber.optional(),
  /** Paths, or "*" for every file (the first MAX_LINKED_FILES of them). */
  files: z.union([z.literal("*"), z.array(relativePath).max(MAX_LINKED_FILES)]),
  outboards: z.boolean().optional(),
  /** Required for a private dataset, ignored for a public one. */
  delegationToken: z.string().min(1).optional(),
});

export const linkedFile = z.object({
  path: relativePath,
  sha256: sha256Hex,
  size: count,
  url: linkUrl,
  outboardUrl: linkUrl.optional(),
});

export const linksResponse = z.object({
  expiresAt: datetime,
  dataset: datasetRecord,
  version: versionRecord,
  manifest: manifestRef.extend({ url: linkUrl }),
  files: z.array(linkedFile).max(MAX_LINKED_FILES),
  /** True when "*" matched more files than one answer holds; ask for the rest by path. */
  truncated: z.boolean().optional(),
});

/** Every refusal the gate gives, whatever the reason: a 404 with exactly this body. */
export const GATE_NOT_FOUND = { error: "NotFound" } as const;
export const gateError = z.object({ error: z.literal("NotFound") });

/** `GET /igloo/v1/datasets/<owner did>/<dataset>`, newest version first. */
export const gateDatasetResponse = z.object({
  dataset: datasetRecord,
  versions: z.array(versionRecord),
});

// --- The instance API for tools (section 5) ---

export const TOKEN_ACTIONS = ["publish", "share", "read"] as const;
export const tokenAction = z.enum(TOKEN_ACTIONS);

/** The datasets a token may act on: slugs, or `["*"]` for all of them. */
export const tokenDatasets = z.union([z.tuple([z.literal("*")]), z.array(slug)]);

export const publishingToken = z.object({
  name: z.string(),
  datasets: tokenDatasets,
  actions: z.array(tokenAction),
  /** Absent for a token that doesn't expire. */
  expiresAt: datetime.optional(),
});

/**
 * What the tool routes can refuse with. A tool must still cope with a code that
 * isn't here (show `message`): a newer instance may have more.
 */
export const API_ERROR_CODES = [
  // The request, or the token it carries.
  "InvalidRequest",
  "TooLarge",
  "InvalidToken",
  "NotAllowed",
  "NotFound",
  "RateLimited",
  // Whether this account may publish here, and how much.
  "UploadsOff",
  "ReadOnly",
  "NoStorage",
  "TermsNeeded",
  "LicenseNeeded",
  "FileTooLarge",
  "QuotaExceeded",
  // Uploads.
  "NoSuchUpload",
  "IncompleteUpload",
  "WrongSize",
  "KeyTaken",
  // Publishing, and changing what is published.
  "MissingManifest",
  "InvalidManifest",
  "MissingFiles",
  "VersionConflict",
  "VisibilityFixed",
  "PublishedElsewhere",
  "PublicBucket",
  "SignedOut",
  "NoSpaces",
  "SpacePolicyMismatch",
  "NotPublished",
  "OutOfStep",
  // Members.
  "NotPrivate",
  "UnknownPerson",
  // Something behind the instance, or the instance itself.
  "StorageFailed",
  "AccountServerFailed",
  "Failed",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** Errors from the tool routes. */
export const apiError = z.object({
  error: z.enum(API_ERROR_CODES).or(z.string().min(1)),
  message: z.string(),
  /** With `VersionConflict`: the version the next manifest must have. */
  expected: versionNumber.optional(),
});

/** `GET /igloo/v1/whoami` */
export const whoamiResponse = z.object({
  owner: did,
  /** Absent when the owner's handle doesn't resolve. */
  handle: handle.optional(),
  token: publishingToken,
  /** The bucket key can't write, so uploads are refused. */
  readOnly: z.boolean(),
  /**
   * The bucket and folder that are the location root, by name only, so a tool
   * writing with its own key can check it writes to the right place. Absent
   * from instances older than this field.
   */
  root: z.object({ bucket: z.string().min(1), prefix: z.string().min(1).optional() }).optional(),
  locations,
});

/** An object to upload. Its key is made from its hash: sha256, or blake3 for an outboard. */
export const uploadObject = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("blob"),
    sha256: sha256Hex,
    blake3: blake3Hex.optional(),
    size: count,
  }),
  z.object({
    kind: z.literal("outboard"),
    sha256: sha256Hex.optional(),
    blake3: blake3Hex,
    size: count,
  }),
  z.object({
    kind: z.literal("manifest"),
    sha256: sha256Hex,
    blake3: blake3Hex.optional(),
    size: count,
  }),
]);

/** `POST /igloo/v1/uploads` */
export const uploadsRequest = z.object({
  dataset: slug,
  objects: z.array(uploadObject).min(1),
});

/** Objects larger than this are uploaded in parts. */
export const MULTIPART_THRESHOLD_BYTES = 64 * 1024 * 1024;

const partNumber = z.number().int().min(1).max(10_000);

export const multipartUpload = z.object({
  id: z.string().min(1),
  /** Bytes in every part but the last. */
  partSize: count.positive(),
  parts: z.array(z.object({ n: partNumber, url: linkUrl })).min(1),
});

/** One answer per requested object, in the same order. */
export const uploadTarget = z
  .object({
    key: relativePath,
    exists: z.boolean(),
    /** A signed PUT link, for an object uploaded in one go. */
    url: linkUrl.optional(),
    /** Goes with `url`: headers the PUT must send unchanged. */
    headers: z.record(z.string(), z.string()).optional(),
    /** For an object uploaded in parts. */
    upload: multipartUpload.optional(),
  })
  .refine(
    ({ exists, url, upload }) => Number(!!url) + Number(!!upload) === (exists ? 0 : 1),
    "expected one of url or upload, and neither when the object exists",
  )
  .refine(({ url, headers }) => !headers || !!url, "headers only go with url");

export const uploadsResponse = z.object({ objects: z.array(uploadTarget) });

/** `POST /igloo/v1/uploads/complete` */
export const completeUploadRequest = z.object({
  dataset: slug,
  key: relativePath,
  id: z.string().min(1),
  parts: z.array(z.object({ n: partNumber, etag: z.string().min(1) })).min(1),
});

export const completeUploadResponse = z.object({ key: relativePath });

/** `POST /igloo/v1/publish` */
export const publishRequest = z.object({
  dataset: slug,
  private: z.boolean(),
  manifest: manifestRef,
  meta: datasetMeta.optional(),
  note: versionNote.optional(),
});

export const publishResponse = z.object({
  name: datasetName,
  pinned,
  version: versionNumber,
  /** The record's URI: `at://…`, or `at:space/…` for a private dataset. */
  uri: z.string().regex(/^at:(?:\/\/|space\/)\S+$/, "expected an AT URI"),
});

/** `GET /igloo/v1/next-version` */
export const nextVersionQuery = z.object({ dataset: slug });
export const nextVersionResponse = z.object({
  version: versionNumber,
  previous: z.object({ manifest: manifestRef }).optional(),
});

/** One of the owner's datasets: its record as it is now, and whether it is private. */
export const toolDataset = z.object({ dataset: datasetRecord, private: z.boolean() });

/** `GET /igloo/v1/datasets` */
export const toolDatasetsResponse = z.object({ datasets: z.array(toolDataset) });

/** `GET /igloo/v1/versions`, newest first. */
export const versionsQuery = z.object({ dataset: slug });
export const versionsResponse = z.object({
  versions: z.array(versionRecord),
  private: z.boolean(),
});

/**
 * `POST /igloo/v1/metadata`, answered with a `toolDataset`. A field left out is
 * left alone; an empty string or list clears it.
 */
export const updateMetadataRequest = z.object({ dataset: slug, meta: datasetMeta });

/** `POST /igloo/v1/locations`, answered with a `toolDataset`. `remove` names locations by URL. */
export const updateLocationsRequest = z
  .object({
    dataset: slug,
    add: z.array(location).max(MAX_LOCATIONS).optional(),
    remove: z.array(z.string().min(1).max(2048)).max(MAX_LOCATIONS).optional(),
  })
  .refine(({ add, remove }) => !!add?.length || !!remove?.length, "expected add or remove");

/** `GET /igloo/v1/members` */
export const membersQuery = z.object({ dataset: slug });
export const member = z.object({ did, handle: handle.optional() });
export const membersResponse = z.object({ members: z.array(member) });

/** `POST /igloo/v1/members` */
export const updateMembersRequest = z.object({
  dataset: slug,
  add: z.array(handleOrDid).optional(),
  remove: z.array(handleOrDid).optional(),
});
export const updateMembersResponse = z.object({
  members: z.array(member),
  /** How long someone just removed can still use what they already have. */
  limits: z.object({
    /** Links already issued. New ones stop at once. */
    linkSeconds: count,
    /** The dataset's records. */
    recordSeconds: count,
  }),
});

// --- The main site (section 6) ---

export const datasetSummary = z.object({
  /** `<handle>/<slug>`, or `<did>/<slug>` without a valid handle. */
  name: datasetName,
  did,
  handle: handle.optional(),
  slug,
  /** Absent until the first version exists, like `latest`. */
  pinned: pinned.optional(),
  title: datasetMeta.shape.title,
  description: datasetMeta.shape.description,
  license: datasetMeta.shape.license,
  tags: datasetMeta.shape.tags,
  latest: versionSummary.extend({ version: versionNumber, createdAt: datetime }).optional(),
  locations,
  /** The record's `updatedAt`, or its `createdAt` if it was never updated. */
  updatedAt: datetime,
});

/** An empty query parameter (`?q=`) means the same as a missing one. */
const param = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

/** `GET /api/v1/search`. Takes the query string's values as they come. */
export const searchQuery = z.object({
  q: param(z.string()),
  /** Matches column names. */
  column: param(z.string()),
  /** The DuckDB type of some column. */
  type: param(z.string()),
  format: param(fileFormat),
  tag: param(tag),
  owner: param(handleOrDid),
  limit: param(z.coerce.number().int().min(1).max(100)),
  cursor: param(z.string()),
});

export const searchResponse = z.object({
  datasets: z.array(datasetSummary),
  /** Absent on the last page. */
  cursor: z.string().optional(),
});

/** `GET /api/v1/datasets/<handle or did>/<slug>` */
export const datasetResponse = z.object({
  dataset: datasetSummary,
  record: datasetRecord,
  versions: z.array(versionRecord),
});

/** `GET /api/v1/owners/<handle or did>` */
export const ownerResponse = z.object({
  owner: z.object({
    did,
    handle: handle.optional(),
    displayName: z.string().optional(),
    avatar: linkUrl.optional(),
  }),
  datasets: z.array(datasetSummary),
});

export type GateInfo = z.infer<typeof gateInfo>;
export type LinksRequest = z.infer<typeof linksRequest>;
export type LinkedFile = z.infer<typeof linkedFile>;
export type LinksResponse = z.infer<typeof linksResponse>;
export type GateError = z.infer<typeof gateError>;
export type GateDatasetResponse = z.infer<typeof gateDatasetResponse>;
export type TokenAction = z.infer<typeof tokenAction>;
export type PublishingToken = z.infer<typeof publishingToken>;
export type ApiError = z.infer<typeof apiError>;
export type WhoamiResponse = z.infer<typeof whoamiResponse>;
export type UploadObject = z.infer<typeof uploadObject>;
export type UploadsRequest = z.infer<typeof uploadsRequest>;
export type MultipartUpload = z.infer<typeof multipartUpload>;
export type UploadTarget = z.infer<typeof uploadTarget>;
export type UploadsResponse = z.infer<typeof uploadsResponse>;
export type CompleteUploadRequest = z.infer<typeof completeUploadRequest>;
export type CompleteUploadResponse = z.infer<typeof completeUploadResponse>;
export type PublishRequest = z.infer<typeof publishRequest>;
export type PublishResponse = z.infer<typeof publishResponse>;
export type NextVersionQuery = z.infer<typeof nextVersionQuery>;
export type NextVersionResponse = z.infer<typeof nextVersionResponse>;
export type ToolDataset = z.infer<typeof toolDataset>;
export type VersionsResponse = z.infer<typeof versionsResponse>;
export type UpdateMetadataRequest = z.infer<typeof updateMetadataRequest>;
export type UpdateLocationsRequest = z.infer<typeof updateLocationsRequest>;
export type ToolDatasetsResponse = z.infer<typeof toolDatasetsResponse>;
export type MembersQuery = z.infer<typeof membersQuery>;
export type Member = z.infer<typeof member>;
export type MembersResponse = z.infer<typeof membersResponse>;
export type UpdateMembersRequest = z.infer<typeof updateMembersRequest>;
export type UpdateMembersResponse = z.infer<typeof updateMembersResponse>;
export type DatasetSummary = z.infer<typeof datasetSummary>;
export type SearchQuery = z.infer<typeof searchQuery>;
export type SearchResponse = z.infer<typeof searchResponse>;
export type DatasetResponse = z.infer<typeof datasetResponse>;
export type OwnerResponse = z.infer<typeof ownerResponse>;
