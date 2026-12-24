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
import {
  attachment,
  checkExpires,
  checkPart,
  checkRange,
  checkSha256,
  checkSize,
  exactly,
  ignoreNotFound,
  sizeMismatch,
  type ObjectInfo,
  type ObjectLister,
  type ObjectReader,
  type ObjectStore,
  type OpenedConnection,
} from "./objects.ts";

/** One request copies at most 5 GB. */
const MAX_COPY_BYTES = 5 * 1000 ** 3;

export function openConnection(
  settings: Connection,
  credentials: CredentialProvider,
): OpenedConnection {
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
    maxCopyBytes: MAX_COPY_BYTES,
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
        return getSignedUrl(
          client,
          new UploadPartCommand({
            ...at(key),
            UploadId: uploadId,
            PartNumber: checkPart(n),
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
  checkRange({ offset, length });
  return `bytes=${offset}-${length === undefined ? "" : offset + length - 1}`;
}

function base64Sha256(hex: string): string {
  return Buffer.from(checkSha256(hex), "hex").toString("base64");
}

const encodePath = (key: string) => key.split("/").map(encodeURIComponent).join("/");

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
