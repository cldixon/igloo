/**
 * The console API's shapes, used by the server and by the pages in `web/`.
 * docs/console-api.md describes each route. A value that isn't there is left
 * out, never null.
 */
import type {
  Column,
  DatasetMeta,
  DatasetRecord,
  ManifestRef,
  VersionRecord,
} from "@igloo/lexicon";
import type { Member, MultipartUpload, TokenAction } from "@igloo/lexicon/api";

export type { Column, DatasetMeta, DatasetRecord, Member, MultipartUpload, TokenAction };
export type { VersionRecord };

/** Every failed request: an HTTP error status with this body. */
export type ErrorBody = { error: string; message: string };

export type Status = {
  software: string;
  url: string;
  mode: "single" | "multi";
  /** Single mode: whether there is an owner yet. Always true in multi mode. */
  claimed: boolean;
  /** Whether anyone (single: the owner) can upload; false in multi mode with uploads off. */
  uploads: boolean;
  /** What the instance calls itself, once it has an owner who set it. */
  name?: string;
  description?: string;
  /** Single mode, once claimed. */
  owner?: { did: string; handle?: string };
  mainSite?: string;
  /** The signed-in account. */
  account?: {
    did: string;
    handle?: string;
    admin: boolean;
    /** Whether this account may upload and publish. Hide those pages when false. */
    uploads: boolean;
    readOnly: boolean;
    /** Whether AI drafts are available. */
    ai: boolean;
    /** Multi mode: publishing first needs POST /api/account/terms. */
    termsNeeded: boolean;
  };
};

/** What to accept before a first publish on a shared instance. */
export type Terms = {
  /** Send this back when accepting, so that what was accepted is what was shown. */
  version: string;
  title: string;
  /** Paragraphs separated by blank lines; plain text. */
  text: string;
  /** Not reviewed by a lawyer yet. */
  draft: boolean;
};

export type PublicDataset = {
  owner: { did: string; handle?: string };
  dataset: DatasetRecord;
  /** The latest version's record. */
  version: VersionRecord;
};

export type InstanceProfile = {
  url: string;
  name?: string;
  description?: string;
  uri?: string;
  createdAt?: string;
};

export type Warning = {
  code:
    | "s3-egress"
    | "public-bucket"
    | "signed-out"
    | "stale-locations"
    | "no-instance-record"
    | "no-spaces";
  message: string;
};

export type RebuildResult = {
  startedAt: string;
  finishedAt?: string;
  /** Datasets whose records and manifests are back in the database. */
  datasets: { slug: string; private: boolean; versions: number }[];
  /** What could not be brought back, and why. */
  skipped: { name: string; reason: string }[];
  error?: string;
};

export type InstanceDetail = {
  software: string;
  profile: InstanceProfile;
  storage: {
    /** The Cloudflare bucket this instance is bound to. Absent for a bucket reached through S3's API. */
    provider?: "r2";
    /** Absent for AWS itself. */
    endpoint?: string;
    region: string;
    bucket: string;
    prefix?: string;
    publicUrl?: string;
    readOnly: boolean;
  };
  linkSeconds: number;
  /** Multi mode, for accounts that aren't admins. */
  limits?: { quotaBytes: number; usedBytes: number; maxFileBytes: number };
  warnings: Warning[];
  /** The last rebuild since the server started. */
  rebuild?: RebuildResult;
};

export type SelfTestResult = {
  ok: boolean;
  checks: { name: string; status: "pass" | "fail" | "skip"; detail?: string }[];
};

export type UpdateCheck = {
  current: string;
  /** Absent when GitHub couldn't be asked or there is no release. */
  latest?: { version: string; url: string };
  updateAvailable: boolean;
};

export type DatasetState = "draft" | "published" | "unpublished";

export type Dataset = DatasetMeta & {
  slug: string;
  private: boolean;
  /** `draft`: never published. `unpublished`: its records were deleted; its files are kept. */
  state: DatasetState;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  /** The latest published version. */
  latest?: Version;
  /**
   * While published: where its record says the files are, best first. `own` ones
   * are this instance; they follow from its settings and can't be removed.
   */
  locations?: { type: "https" | "gate"; url: string; own: boolean }[];
  /** The next version being prepared. */
  draft?: { files: number; bytes: number; pending: number; failed: number };
};

export type Version = {
  version: number;
  manifest: ManifestRef;
  uri: string;
  /** The name that never changes meaning: `did/slug@sha256:…`. */
  pinned: string;
  record: VersionRecord;
};

export type DraftFile = {
  id: string;
  path: string;
  size: number;
  /**
   * `uploading`: waiting for the browser. `processing`: the server is hashing and
   * measuring it. `ready`. `failed`: see `error`; delete it or upload it again.
   */
  status: "uploading" | "processing" | "ready" | "failed";
  error?: string;
  sha256?: string;
  blake3?: string;
  format?: string;
  rows?: number;
  schema?: Column[];
  /** A file already in the bucket, published where it is. Absent for uploads. */
  key?: string;
};

export type Draft = { createdAt: string; files: DraftFile[] };

export type DatasetDetail = { dataset: Dataset; draft?: Draft; versions: Version[] };

/** Where to send an upload's bytes. Exactly one of `url` and `upload`, or neither if it exists. */
export type UploadInstruction = {
  file: DraftFile;
  /** The bucket already has these bytes; nothing to send. */
  exists: boolean;
  url?: string;
  headers?: Record<string, string>;
  upload?: MultipartUpload;
};

export type BucketObject = { key: string; size: number; lastModified?: string };

export type Published = {
  name: string;
  pinned: string;
  version: number;
  uri: string;
};

export type Token = {
  id: string;
  name: string;
  /** The first characters, to tell tokens apart. */
  prefix: string;
  datasets: string[];
  actions: TokenAction[];
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
};

export type GateLogEntry = {
  at: string;
  dataset?: string;
  action: "links" | "file" | "manifest" | "dataset";
  /** The reader's DID, for private datasets. */
  reader?: string;
  version?: number;
  /** How many files were asked for. */
  files?: number;
  allowed: boolean;
  /** Why it was refused. */
  reason?: string;
};

export type Account = {
  did: string;
  handle?: string;
  createdAt: string;
  hidden: boolean;
  admin: boolean;
  datasets: number;
  usedBytes: number;
};
