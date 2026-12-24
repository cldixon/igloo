/** What storage can do, whatever provides it: s3.ts for S3's API, r2.ts for a Worker's R2 binding. */
import type { Connection } from "./connections.ts";
import { NotFoundError, StorageError } from "./errors.ts";

export interface ObjectInfo {
  key: string;
  /** Size of the whole object, also when only a range was read. */
  size: number;
  /** As the provider sent it, quotes included. */
  etag?: string;
  contentType?: string;
  lastModified?: Date;
}

export interface ObjectBody extends ObjectInfo {
  /** Read it or cancel it; an abandoned body holds its connection open. */
  body: ReadableStream<Uint8Array>;
  /** The bytes in `body`: the range asked for, cut at the end of the object. */
  range: { offset: number; length: number };
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
}

export type SignGetOptions = {
  /** Seconds the link works for, 1 to 604800 (7 days). */
  expiresIn: number;
  /** Save as this name. Blob keys are hashes, so browsers need to be told. */
  filename?: string;
  contentType?: string;
};

export type SignPutOptions = {
  expiresIn: number;
  /** The link only accepts exactly this many bytes. */
  size: number;
  /** Hex sha256. The bucket then refuses any other content, but see SignedPut.headers. */
  sha256?: string;
};

export type SignedPut = {
  url: string;
  /** Headers the uploader must send exactly as given. Empty unless `sha256` was asked for. */
  headers: Record<string, string>;
};

/**
 * Reading by key: everything the gate needs, and all it is given. It can't
 * list, so a mistake in the gate can't reveal what else is in a bucket.
 *
 * All keys are relative to the connection's root (see keys.ts). Failures
 * are StorageErrors (see errors.ts).
 */
export interface ObjectReader {
  readonly connection: Readonly<Connection>;
  head(key: string): Promise<ObjectInfo>;
  /** False only when the bucket says it isn't there; other failures throw. */
  exists(key: string): Promise<boolean>;
  get(key: string, options?: { range?: { offset: number; length?: number } }): Promise<ObjectBody>;
  /** A link that reads this one object, with or without a Range header. */
  signGet(key: string, options: SignGetOptions): Promise<string>;
}

/** Reading and writing one connection's files. Writes throw ReadOnlyError when it is read-only. */
export interface ObjectStore extends ObjectReader {
  /** One request, so at most 5 GB. A stream must hold exactly `size` bytes. */
  put(
    key: string,
    body: ReadableStream<Uint8Array> | Uint8Array | string,
    options?: { size?: number; contentType?: string },
  ): Promise<{ etag?: string }>;
  /** Succeeds when the object is already gone. */
  delete(key: string): Promise<void>;
  /** The largest object copy() takes. */
  readonly maxCopyBytes: number;
  /** Within this connection, inside the bucket. */
  copy(from: string, to: string): Promise<void>;
  signPut(key: string, options: SignPutOptions): Promise<SignedPut>;
  createMultipart(key: string, options?: { contentType?: string }): Promise<{ uploadId: string }>;
  /** A link to PUT part `n` (from 1). Every part but the last must be at least 5 MiB. */
  signPart(
    key: string,
    uploadId: string,
    n: number,
    options: { expiresIn: number; size?: number },
  ): Promise<string>;
  /** `etag` is the ETag header each part's PUT answered with. */
  completeMultipart(
    key: string,
    uploadId: string,
    parts: { n: number; etag: string }[],
  ): Promise<{ etag?: string }>;
  /** Drops the parts uploaded so far. Succeeds when the upload is already gone. */
  abortMultipart(key: string, uploadId: string): Promise<void>;
  /**
   * Let pages at `origin` upload to the bucket and read from it, by giving the bucket a CORS rule.
   * Only when the bucket has no rules at all: someone's own rules are never replaced. Answers
   * whether it set one. Never throws: many keys may not change a bucket's settings.
   */
  allowBrowser(origin: string): Promise<boolean>;
}

/** Listing, for the owner's console only. Kept apart so that it has to be asked for by name. */
export interface ObjectLister {
  readonly connection: Readonly<Connection>;
  /** Objects whose key starts with `prefix`, in key order. Pass `cursor` back for the next page. */
  list(
    prefix?: string,
    cursor?: string,
    limit?: number,
  ): Promise<{ objects: ObjectInfo[]; cursor?: string }>;
}

/** One connection's files, by what each holder may do with them. */
export type OpenedConnection = { reader: ObjectReader; store: ObjectStore; lister: ObjectLister };

const MAX_EXPIRES = 7 * 24 * 60 * 60;
export const MAX_PARTS = 10_000;

export function checkExpires(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_EXPIRES) {
    throw new StorageError(`Links last 1 to ${MAX_EXPIRES} seconds`, "InvalidExpiry");
  }
  return seconds;
}

export function checkSize(size: number): number {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new StorageError("Invalid upload size", "InvalidSize");
  }
  return size;
}

export function checkPart(n: number): number {
  if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) {
    throw new StorageError(`Part numbers go from 1 to ${MAX_PARTS}`, "InvalidPart");
  }
  return n;
}

export function checkSha256(hex: string): string {
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new StorageError("sha256 must be 64 lowercase hex digits", "InvalidHash");
  }
  return hex;
}

export function checkRange({ offset, length }: { offset: number; length?: number }): void {
  const valid = (n: number, min: number) => Number.isSafeInteger(n) && n >= min;
  if (!valid(offset, 0) || (length !== undefined && !valid(length, 1))) {
    throw new StorageError("Invalid byte range", "InvalidRange");
  }
}

/** RFC 6266, with a plain ASCII name for old clients and the real one after it. */
export function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export const sizeMismatch = (size: number) =>
  new StorageError(`The upload was not the ${size} bytes promised`, "SizeMismatch");

/**
 * Pass a stream through, failing unless it holds exactly `size` bytes. The
 * last chunk is held until the end is known: sent any earlier, it could
 * complete the upload before an extra byte turns up.
 */
export function exactly(size: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  let held: Uint8Array | undefined;
  return new TransformStream({
    transform(chunk, controller) {
      if (chunk.byteLength === 0) return;
      seen += chunk.byteLength;
      if (seen > size) throw sizeMismatch(size);
      if (held) controller.enqueue(held);
      held = chunk;
    },
    flush(controller) {
      if (seen !== size) throw sizeMismatch(size);
      if (held) controller.enqueue(held);
    },
  });
}

export function ignoreNotFound(error: unknown): void {
  if (!(error instanceof NotFoundError)) throw error;
}
