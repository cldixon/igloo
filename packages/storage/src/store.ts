import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetBucketCorsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import type { Connection } from "./connections.ts";
import type { CredentialProvider } from "./credentials.ts";
import { NotFoundError, ReadOnlyError, StorageError, toStorageError } from "./errors.ts";
import { bucketKey, bucketListPrefix, normalizePrefix, relativeKey } from "./keys.ts";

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
  /** Within this connection, inside the bucket. At most 5 GB. */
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

const MAX_EXPIRES = 7 * 24 * 60 * 60;
const MAX_PARTS = 10_000;

export function openConnection(
  settings: Connection,
  credentials: CredentialProvider,
): { reader: ObjectReader; store: ObjectStore; lister: ObjectLister } {
  const connection = Object.freeze({ ...settings });
  const Bucket = connection.bucket;
  const prefix = normalizePrefix(connection.prefix);
  // Everything below closes over the client, so neither it nor the
  // credentials can be reached, or logged, through the objects returned.
  const client = new S3Client({
    region: connection.region,
    endpoint: connection.endpoint,
    forcePathStyle: connection.forcePathStyle ?? false,
    credentials,
    // The SDK's newer default checksums break signed uploads (it signs the
    // checksum of an empty body) and some other providers.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // Failures are thrown; the SDK would also print some to the console.
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });

  const at = (key: string) => ({ Bucket, Key: bucketKey(prefix, key) });
  const attempt = async <T>(operation: string, key: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw toStorageError(operation, key, error);
    }
  };
  const writable = (operation: string) => {
    if (connection.readOnly) throw new ReadOnlyError(operation);
  };

  const reader: ObjectReader = {
    connection,
    head: (key) =>
      attempt("head", key, async () => {
        const res = await client.send(new HeadObjectCommand(at(key)));
        return info(key, res.ContentLength ?? 0, res);
      }),
    async exists(key) {
      try {
        await reader.head(key);
        return true;
      } catch (error) {
        if (error instanceof NotFoundError) return false;
        throw error;
      }
    },
    get: (key, { range } = {}) =>
      attempt("get", key, async () => {
        const res = await client.send(
          new GetObjectCommand({ ...at(key), Range: range && rangeHeader(range) }),
        );
        const length = res.ContentLength ?? 0;
        // "bytes 0-9/1234"
        const total = /\/(\d+)$/.exec(res.ContentRange ?? "")?.[1];
        if (range && total === undefined) {
          throw new StorageError("The bucket ignored a Range request", "RangeIgnored");
        }
        const body = (res.Body?.transformToWebStream() ??
          new Blob([]).stream()) as ReadableStream<Uint8Array>;
        return {
          ...info(key, total === undefined ? length : Number(total), res),
          body,
          range: { offset: range?.offset ?? 0, length },
          bytes: async () => new Uint8Array(await new Response(body).arrayBuffer()),
          text: () => new Response(body).text(),
        };
      }),
    signGet: (key, { expiresIn, filename, contentType }) =>
      attempt("signGet", key, () =>
        getSignedUrl(
          client,
          new GetObjectCommand({
            ...at(key),
            ResponseContentType: contentType,
            ResponseContentDisposition: filename === undefined ? undefined : attachment(filename),
          }),
          { expiresIn: checkExpires(expiresIn) },
        ),
      ),
  };

  const store: ObjectStore = {
    ...reader,
    async put(key, body, { size, contentType } = {}) {
      writable("put");
      return attempt("put", key, async () => {
        const target = at(key);
        const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
        if (bytes instanceof Uint8Array) {
          if (size !== undefined && size !== bytes.length) throw sizeMismatch(size);
        } else if (size === undefined) {
          throw new StorageError("A streamed upload needs a size", "MissingSize");
        }
        const command = (Body: Uint8Array | Readable, ContentLength: number) =>
          new PutObjectCommand({ ...target, Body, ContentLength, ContentType: contentType });
        const res =
          bytes instanceof Uint8Array
            ? await client.send(command(bytes, bytes.length))
            : await sendStream(bytes, checkSize(size!), (body, abortSignal) =>
                client.send(command(body, size!), { abortSignal }),
              );
        return { etag: res.ETag };
      });
    },
    async delete(key) {
      writable("delete");
      await attempt("delete", key, () => client.send(new DeleteObjectCommand(at(key)))).catch(
        ignoreNotFound,
      );
    },
    async allowBrowser(origin) {
      if (connection.readOnly) return false;
      try {
        const existing = await client.send(new GetBucketCorsCommand({ Bucket })).then(
          (res) => res.CORSRules ?? [],
          (error: { name?: string; $metadata?: { httpStatusCode?: number } }) => {
            if (error.name === "NoSuchCORSConfiguration" || error.$metadata?.httpStatusCode === 404)
              return [];
            throw error;
          },
        );
        if (existing.length > 0) return false;
        await client.send(
          new PutBucketCorsCommand({
            Bucket,
            CORSConfiguration: {
              CORSRules: [
                {
                  AllowedOrigins: [origin],
                  AllowedMethods: ["GET", "HEAD", "PUT"],
                  AllowedHeaders: ["*"],
                  ExposeHeaders: ["ETag", "Content-Range", "Accept-Ranges"],
                  MaxAgeSeconds: 3600,
                },
              ],
            },
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
    async copy(from, to) {
      writable("copy");
      await attempt("copy", from, () =>
        client.send(
          new CopyObjectCommand({
            ...at(to),
            CopySource: `${Bucket}/${encodePath(bucketKey(prefix, from))}`,
          }),
        ),
      );
    },
    async signPut(key, { expiresIn, size, sha256 }) {
      writable("signPut");
      return attempt("signPut", key, async () => {
        const headers: Record<string, string> = sha256
          ? { "x-amz-checksum-sha256": base64Sha256(sha256) }
          : {};
        const url = await getSignedUrl(
          client,
          new PutObjectCommand({
            ...at(key),
            ContentLength: checkSize(size),
            ChecksumSHA256: headers["x-amz-checksum-sha256"],
          }),
          {
            expiresIn: checkExpires(expiresIn),
            // Left in the query string, S3 would ignore it. As a signed header it is
            // checked against the content, and can't be left out.
            unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
          },
        );
        return { url, headers };
      });
    },
    async createMultipart(key, { contentType } = {}) {
      writable("createMultipart");
      return attempt("createMultipart", key, async () => {
        const res = await client.send(
          new CreateMultipartUploadCommand({ ...at(key), ContentType: contentType }),
        );
        if (!res.UploadId) throw new StorageError("The bucket gave no upload id", "NoUploadId");
        return { uploadId: res.UploadId };
      });
    },
    async signPart(key, uploadId, n, { expiresIn, size }) {
      writable("signPart");
      return attempt("signPart", key, () => {
        if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) {
          throw new StorageError(`Part numbers go from 1 to ${MAX_PARTS}`, "InvalidPart");
        }
        return getSignedUrl(
          client,
          new UploadPartCommand({
            ...at(key),
            UploadId: uploadId,
            PartNumber: n,
            ContentLength: size === undefined ? undefined : checkSize(size),
          }),
          { expiresIn: checkExpires(expiresIn) },
        );
      });
    },
    async completeMultipart(key, uploadId, parts) {
      writable("completeMultipart");
      return attempt("completeMultipart", key, async () => {
        const res = await client.send(
          new CompleteMultipartUploadCommand({
            ...at(key),
            UploadId: uploadId,
            MultipartUpload: {
              Parts: parts
                .slice()
                .sort((a, b) => a.n - b.n)
                .map(({ n, etag }) => ({ PartNumber: n, ETag: etag })),
            },
          }),
        );
        return { etag: res.ETag };
      });
    },
    async abortMultipart(key, uploadId) {
      writable("abortMultipart");
      await attempt("abortMultipart", key, () =>
        client.send(new AbortMultipartUploadCommand({ ...at(key), UploadId: uploadId })),
      ).catch(ignoreNotFound);
    },
  };

  const lister: ObjectLister = {
    connection,
    list: (start = "", cursor, limit = 1000) =>
      attempt("list", start, async () => {
        const res = await client.send(
          new ListObjectsV2Command({
            Bucket,
            Prefix: bucketListPrefix(prefix, start),
            ContinuationToken: cursor,
            MaxKeys: limit,
          }),
        );
        const objects = (res.Contents ?? []).flatMap((object) => {
          const key = relativeKey(prefix, object.Key ?? "");
          if (key === null) return [];
          return {
            key,
            size: object.Size ?? 0,
            etag: object.ETag,
            lastModified: object.LastModified,
          };
        });
        return { objects, cursor: res.IsTruncated ? res.NextContinuationToken : undefined };
      }),
  };

  return {
    reader: Object.freeze(reader),
    store: Object.freeze(store),
    lister: Object.freeze(lister),
  };
}

function info(
  key: string,
  size: number,
  res: { ETag?: string; ContentType?: string; LastModified?: Date },
): ObjectInfo {
  return {
    key,
    size,
    etag: res.ETag,
    contentType: res.ContentType,
    lastModified: res.LastModified,
  };
}

function rangeHeader({ offset, length }: { offset: number; length?: number }): string {
  const valid = (n: number, min: number) => Number.isSafeInteger(n) && n >= min;
  if (!valid(offset, 0) || (length !== undefined && !valid(length, 1))) {
    throw new StorageError("Invalid byte range", "InvalidRange");
  }
  return `bytes=${offset}-${length === undefined ? "" : offset + length - 1}`;
}

function checkExpires(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_EXPIRES) {
    throw new StorageError(`Links last 1 to ${MAX_EXPIRES} seconds`, "InvalidExpiry");
  }
  return seconds;
}

function checkSize(size: number): number {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new StorageError("Invalid upload size", "InvalidSize");
  }
  return size;
}

function base64Sha256(hex: string): string {
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new StorageError("sha256 must be 64 lowercase hex digits", "InvalidHash");
  }
  return Buffer.from(hex, "hex").toString("base64");
}

const encodePath = (key: string) => key.split("/").map(encodeURIComponent).join("/");

/** RFC 6266, with a plain ASCII name for old clients and the real one after it. */
function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const sizeMismatch = (size: number) =>
  new StorageError(`The upload was not the ${size} bytes promised`, "SizeMismatch");

/**
 * Send a request whose body is a stream, as the Node stream the SDK takes. The
 * SDK doesn't handle the stream failing (a visitor going away mid-upload), and
 * an unhandled stream error ends the process; so catch it and drop the request.
 */
async function sendStream<T>(
  stream: ReadableStream<Uint8Array>,
  size: number,
  send: (body: Readable, abortSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const body = Readable.fromWeb(stream.pipeThrough(exactly(size)) as unknown as NodeWebStream);
  const abort = new AbortController();
  let failure: unknown;
  body.on("error", (error) => {
    failure ??= error;
    abort.abort();
  });
  try {
    return await send(body, abort.signal);
  } catch (error) {
    throw failure ?? error;
  } finally {
    body.destroy();
  }
}

/**
 * Pass a stream through, failing unless it holds exactly `size` bytes. The
 * last chunk is held until the end is known: sent any earlier, it could
 * complete the upload before an extra byte turns up.
 */
function exactly(size: number): TransformStream<Uint8Array, Uint8Array> {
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

function ignoreNotFound(error: unknown): void {
  if (!(error instanceof NotFoundError)) throw error;
}
