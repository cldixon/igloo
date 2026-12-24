/** A bucket a Worker reaches through its R2 binding, with links that the Worker serves itself. */
import type { Connection } from "./connections.ts";
import { NotFoundError, ReadOnlyError, StorageError } from "./errors.ts";
import { bucketKey, bucketListPrefix, normalizePrefix, relativeKey } from "./keys.ts";
import {
  checkExpires,
  checkPart,
  checkRange,
  checkSha256,
  checkSize,
  ignoreNotFound,
  sizeMismatch,
  type ObjectInfo,
  type ObjectLister,
  type ObjectReader,
  type ObjectStore,
  type OpenedConnection,
} from "./objects.ts";
import type { LinkSigner } from "./signed-links.ts";
import type { ConnectionOpener } from "./storage.ts";

export * from "./r2-links.ts";
export * from "./signed-links.ts";

/** The parts of a Worker's `R2Bucket` used here, declared so that this also type-checks in Bun. */
export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string, options?: { range?: R2RangeLike }): Promise<R2BodyLike | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBufferView | ArrayBuffer | string,
    options?: { httpMetadata?: { contentType?: string }; sha256?: string },
  ): Promise<R2ObjectLike>;
  delete(key: string): Promise<void>;
  list(options: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: R2ObjectLike[];
    truncated: boolean;
    cursor?: string;
  }>;
  createMultipartUpload(
    key: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<{ uploadId: string }>;
  resumeMultipartUpload(key: string, uploadId: string): R2UploadLike;
}
export type R2RangeLike = { offset?: number; length?: number } | { suffix: number };
export interface R2ObjectLike {
  key: string;
  size: number;
  httpEtag: string;
  uploaded: Date;
  httpMetadata?: { contentType?: string };
}
export interface R2BodyLike extends R2ObjectLike {
  body: ReadableStream<Uint8Array>;
}
export interface R2UploadLike {
  uploadPart(
    n: number,
    value: ReadableStream | ArrayBufferView,
  ): Promise<{ partNumber: number; etag: string }>;
  complete(parts: { partNumber: number; etag: string }[]): Promise<R2ObjectLike>;
  abort(): Promise<void>;
}

/**
 * The binding can't copy, so the bytes go through the Worker. Beyond this they
 * are better left where they are.
 */
const MAX_COPY_BYTES = 256 * 1024 * 1024;

/** Every connection opened with this is in the one bucket the Worker is bound to. */
export const r2Opener =
  (bucket: R2BucketLike, signer: LinkSigner): ConnectionOpener =>
  async (connection) =>
    openR2(bucket, signer, connection);

function openR2(bucket: R2BucketLike, signer: LinkSigner, settings: Connection): OpenedConnection {
  const connection = Object.freeze({ ...settings });
  const prefix = normalizePrefix(connection.prefix);
  const at = (key: string) => bucketKey(prefix, key);
  const until = (seconds: number) => Math.floor(Date.now() / 1000) + checkExpires(seconds);
  const attempt = async <T>(operation: string, key: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw fromR2(operation, key, error);
    }
  };
  const writable = (operation: string) => {
    if (connection.readOnly) throw new ReadOnlyError(operation);
  };

  const reader: ObjectReader = {
    connection,
    head: (key) =>
      attempt("head", key, async () => info(key, found("head", key, await bucket.head(at(key))))),
    exists: (key) => attempt("head", key, async () => (await bucket.head(at(key))) !== null),
    get: (key, { range } = {}) =>
      attempt("get", key, async () => {
        if (range) checkRange(range);
        const object = found("get", key, await bucket.get(at(key), range && { range }));
        const { body, size } = object;
        const offset = range?.offset ?? 0;
        return {
          ...info(key, object),
          body,
          range: { offset, length: Math.min(range?.length ?? Infinity, size - offset) },
          bytes: async () => new Uint8Array(await new Response(body).arrayBuffer()),
          text: () => new Response(body).text(),
        };
      }),
    signGet: (key, { expiresIn, filename, contentType }) =>
      attempt("signGet", key, () =>
        signer.sign({
          op: "get",
          key: at(key),
          expires: until(expiresIn),
          filename,
          type: contentType,
        }),
      ),
  };

  const store: ObjectStore = {
    ...reader,
    maxCopyBytes: MAX_COPY_BYTES,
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
        const value = bytes instanceof Uint8Array ? bytes : fixedLength(bytes, checkSize(size!));
        const { httpEtag } = await bucket.put(target, value, { httpMetadata: { contentType } });
        return { etag: httpEtag };
      });
    },
    async delete(key) {
      writable("delete");
      await attempt("delete", key, () => bucket.delete(at(key)));
    },
    async copy(from, to) {
      writable("copy");
      await attempt("copy", from, async () => {
        const target = at(to);
        const source = found("copy", from, await bucket.get(at(from)));
        await bucket.put(target, source.body, { httpMetadata: source.httpMetadata });
      });
    },
    async signPut(key, { expiresIn, size, sha256 }) {
      writable("signPut");
      return attempt("signPut", key, async () => ({
        url: await signer.sign({
          op: "put",
          key: at(key),
          expires: until(expiresIn),
          size: checkSize(size),
          sha256: sha256 && checkSha256(sha256),
        }),
        // The hash is in the signed address, so the uploader needn't send it.
        headers: {},
      }));
    },
    async createMultipart(key, { contentType } = {}) {
      writable("createMultipart");
      return attempt("createMultipart", key, async () => {
        const { uploadId } = await bucket.createMultipartUpload(at(key), {
          httpMetadata: { contentType },
        });
        return { uploadId };
      });
    },
    async signPart(key, uploadId, n, { expiresIn, size }) {
      writable("signPart");
      return attempt("signPart", key, () =>
        signer.sign({
          op: "part",
          key: at(key),
          expires: until(expiresIn),
          upload: uploadId,
          n: checkPart(n),
          size: size === undefined ? undefined : checkSize(size),
        }),
      );
    },
    async completeMultipart(key, uploadId, parts) {
      writable("completeMultipart");
      return attempt("completeMultipart", key, async () => {
        const { httpEtag } = await bucket
          .resumeMultipartUpload(at(key), uploadId)
          .complete(
            parts
              .map(({ n, etag }) => ({ partNumber: n, etag: etag.replaceAll('"', "") }))
              .sort((a, b) => a.partNumber - b.partNumber),
          );
        return { etag: httpEtag };
      });
    },
    async abortMultipart(key, uploadId) {
      writable("abortMultipart");
      await attempt("abortMultipart", key, () =>
        bucket.resumeMultipartUpload(at(key), uploadId).abort(),
      ).catch(ignoreNotFound);
    },
    // Nothing to set: the links lead to the Worker, which answers any page.
    allowBrowser: async () => false,
  };

  const lister: ObjectLister = {
    connection,
    list: (start = "", cursor, limit = 1000) =>
      attempt("list", start, async () => {
        const page = await bucket.list({ prefix: bucketListPrefix(prefix, start), cursor, limit });
        const objects = page.objects.flatMap((object) => {
          const key = relativeKey(prefix, object.key);
          return key === null ? [] : [info(key, object)];
        });
        return { objects, cursor: page.truncated ? page.cursor : undefined };
      }),
  };

  return {
    reader: Object.freeze(reader),
    store: Object.freeze(store),
    lister: Object.freeze(lister),
  };
}

function found<T>(operation: string, key: string, object: T | null): T {
  if (object) return object;
  const message = `Storage ${operation} failed for ${JSON.stringify(key)}: NoSuchKey (404)`;
  throw new NotFoundError(message, "NoSuchKey", 404);
}

const info = (key: string, object: R2ObjectLike): ObjectInfo => ({
  key,
  size: object.size,
  etag: object.httpEtag,
  contentType: object.httpMetadata?.contentType,
  lastModified: object.uploaded,
});

/** R2 only takes a stream whose length it knows. This one fails if it holds any other length. */
export function fixedLength(
  stream: ReadableStream<Uint8Array>,
  size: number,
): ReadableStream<Uint8Array> {
  const { FixedLengthStream } = globalThis as unknown as {
    FixedLengthStream: new (size: number) => TransformStream<Uint8Array, Uint8Array>;
  };
  return stream.pipeThrough(new FixedLengthStream(size));
}

/**
 * The binding's errors end in R2's own number: "put: … (10037)". Only that is
 * kept (see errors.ts for why).
 */
export function fromR2(operation: string, key: string, error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  const number = Number(/\((\d{5})\)\s*$/.exec(error instanceof Error ? error.message : "")?.[1]);
  const [code, status] = R2_CODES[number] ?? [number ? `R2_${number}` : "Unknown", undefined];
  const message = `Storage ${operation} failed for ${JSON.stringify(key)}: ${code}${status ? ` (${status})` : ""}`;
  return status === 404
    ? new NotFoundError(message, code, status)
    : new StorageError(message, code, status);
}

/** https://developers.cloudflare.com/r2/api/error-codes/ */
const R2_CODES: Record<number, [code: string, status: number]> = {
  10007: ["NoSuchKey", 404],
  10011: ["EntityTooSmall", 400],
  10022: ["MetadataTooLarge", 400],
  10024: ["NoSuchUpload", 404],
  10025: ["InvalidPart", 400],
  10037: ["BadDigest", 400],
  10039: ["InvalidRange", 416],
  10048: ["InvalidPart", 400],
};
