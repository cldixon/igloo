import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetBucketCorsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutObjectCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { s3Client, textOf } from "./client.ts";
import type { Connection } from "./connection.ts";
import { ReadOnlyError, StorageError, toStorageError } from "./errors.ts";
import { bucketFolder, bucketKey, isFile, isFolder } from "./keys.ts";

export interface ObjectInfo {
  key: string;
  size: number;
  /** As the provider sent it, quotes included. */
  etag?: string;
  contentType?: string;
  lastModified?: Date;
}

/** Offsets as HTTP counts them, both ends included; or the last `suffix` bytes. */
export type ByteRange = { first: number; last?: number } | { suffix: number };

export type Page = { folders: string[]; objects: ObjectInfo[]; cursor?: string };

/**
 * One connection's files. All keys are relative to its prefix (see keys.ts),
 * and failures are StorageErrors (see errors.ts). There is no way to delete a
 * file here, and every write throws ReadOnlyError on a read-only connection
 * before anything is sent.
 */
export interface Store {
  head(key: string): Promise<ObjectInfo>;
  /**
   * The bucket's own answer, to pass on: 200, 206 or 416, with the body still
   * to come. Read it or cancel it. Anything else throws.
   */
  get(key: string, options?: { range?: ByteRange; signal?: AbortSignal }): Promise<Response>;
  /** Part of a file, or all of it. `length` is cut at the end of the file. */
  read(key: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
  /** A link that reads this one file, with or without a Range header. */
  signGet(key: string, expiresIn: number): Promise<string>;
  /** Files in and under a folder, in key order. With `level`, only that folder's own. */
  list(options?: {
    folder?: string;
    /** Only keys that go on like this after `folder`. */
    startsWith?: string;
    level?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<Page>;
  /** A link to PUT exactly `size` bytes. */
  signPut(key: string, size: number, expiresIn: number): Promise<string>;
  createMultipart(key: string): Promise<string>;
  signPart(
    key: string,
    part: { id: string; n: number; size: number },
    expiresIn: number,
  ): Promise<string>;
  /** `etag` is the ETag header each part's PUT answered with. */
  completeMultipart(key: string, id: string, parts: { n: number; etag: string }[]): Promise<void>;
  /** Whether the bucket has CORS rules of its own. Null when this key may not look. */
  hasCorsRules(): Promise<boolean | null>;
  /** Replaces the bucket's CORS rules, so only for a bucket without any. */
  setCorsRule(rule: CorsRule): Promise<void>;
}

/** In the form S3 and most providers' consoles take. */
export type CorsRule = {
  AllowedOrigins: string[];
  AllowedMethods: string[];
  AllowedHeaders: string[];
  ExposeHeaders: string[];
  MaxAgeSeconds: number;
};

/** For an answer to begin. A body may take as long as it takes. */
const TIMEOUT_MS = 15_000;

export function openStore(connection: Connection): Store {
  const { bucket: Bucket, prefix } = connection;
  // Everything below closes over the client, so neither it nor the key can be
  // reached, or logged, through the object returned.
  const client = s3Client(connection, { timeoutMs: TIMEOUT_MS });
  // Joining the parts of a large file can take minutes.
  const patient = s3Client(connection, { timeoutMs: 230_000 });
  const at = (key: string) => ({ Bucket, Key: bucketKey(prefix, key) });

  const attempt = async <T>(operation: string, key: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw toStorageError(operation, key, error);
    }
  };
  const write = async <T>(operation: string, key: string, run: () => Promise<T>): Promise<T> => {
    if (connection.access !== "write") throw new ReadOnlyError(operation);
    return attempt(operation, key, run);
  };
  const signGet = (key: string, expiresIn: number) =>
    getSignedUrl(
      client,
      new GetObjectCommand({
        ...at(key),
        ResponseContentDisposition: attachment(key.split("/").pop()!),
      }),
      { expiresIn },
    );

  const store: Store = {
    head: (key) =>
      attempt("head", key, async () => {
        const res = await client.send(new HeadObjectCommand(at(key)));
        return {
          key,
          size: res.ContentLength ?? 0,
          etag: res.ETag,
          contentType: res.ContentType,
          lastModified: res.LastModified,
        };
      }),
    get: (key, { range, signal } = {}) =>
      attempt("get", key, async () => {
        // A signed link and plain fetch: the body is passed on as it comes.
        const url = await signGet(key, 60);
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(new StorageTimeout()), TIMEOUT_MS);
        let res: Response;
        try {
          res = await fetch(url, {
            headers: range && { range: rangeHeader(range) },
            redirect: "manual",
            decompress: false,
            signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if ([200, 206, 416].includes(res.status)) return res;
        const code = errorCode(await textOf(res).catch(() => ""));
        throw { name: code ?? "Unknown", $metadata: { httpStatusCode: res.status } };
      }),
    read: (key, offset, length) =>
      attempt("read", key, async () => {
        if (length === 0) return new Uint8Array();
        const res = await store.get(key, { range: { first: offset, last: offset + length - 1 } });
        if (res.status !== 206) {
          void res.body?.cancel().catch(() => {});
          if (res.status === 416) return new Uint8Array();
          throw new StorageError("The bucket ignored a Range request", "RangeIgnored");
        }
        return new Uint8Array(await res.arrayBuffer());
      }),
    signGet: (key, expiresIn) => attempt("signGet", key, () => signGet(key, expiresIn)),
    list: ({ folder = "", startsWith = "", level, cursor, limit = 1000 } = {}) =>
      attempt("list", folder, async () => {
        const res = await client.send(
          new ListObjectsV2Command({
            Bucket,
            Prefix: bucketFolder(prefix, folder) + startsWith,
            Delimiter: level ? "/" : undefined,
            ContinuationToken: cursor,
            MaxKeys: limit,
          }),
        );
        // Whatever the cursor said, nothing from outside the folder.
        const inside = (key: string | undefined, valid: (key: string) => boolean) => {
          const relative = key?.startsWith(prefix) ? key.slice(prefix.length) : "";
          return relative.startsWith(folder) && valid(relative) ? [relative] : [];
        };
        return {
          folders: (res.CommonPrefixes ?? []).flatMap(({ Prefix }) =>
            inside(Prefix, (key) => key !== "" && isFolder(key) && isFile(`${key}x`)),
          ),
          objects: (res.Contents ?? []).flatMap((object) =>
            inside(object.Key, isFile).map((key) => ({
              key,
              size: object.Size ?? 0,
              etag: object.ETag,
              lastModified: object.LastModified,
            })),
          ),
          cursor: res.IsTruncated ? res.NextContinuationToken : undefined,
        };
      }),
    signPut: (key, size, expiresIn) =>
      write("signPut", key, () =>
        getSignedUrl(client, new PutObjectCommand({ ...at(key), ContentLength: size }), {
          expiresIn,
        }),
      ),
    createMultipart: (key) =>
      write("createMultipart", key, async () => {
        const { UploadId } = await client.send(new CreateMultipartUploadCommand(at(key)));
        if (!UploadId) throw new StorageError("The bucket gave no upload id", "NoUploadId");
        return UploadId;
      }),
    signPart: (key, { id, n, size }, expiresIn) =>
      write("signPart", key, () =>
        getSignedUrl(
          client,
          new UploadPartCommand({ ...at(key), UploadId: id, PartNumber: n, ContentLength: size }),
          { expiresIn },
        ),
      ),
    completeMultipart: (key, id, parts) =>
      write("completeMultipart", key, async () => {
        await patient.send(
          new CompleteMultipartUploadCommand({
            ...at(key),
            UploadId: id,
            MultipartUpload: {
              Parts: [...parts]
                .sort((a, b) => a.n - b.n)
                .map(({ n, etag }) => ({ PartNumber: n, ETag: etag })),
            },
          }),
        );
      }),
    hasCorsRules: async () => {
      try {
        const res = await client.send(new GetBucketCorsCommand({ Bucket }));
        return (res.CORSRules ?? []).length > 0;
      } catch (error) {
        const e = toStorageError("getCors", "", error);
        return e.status === 404 && e.code !== "NoSuchBucket" ? false : null;
      }
    },
    setCorsRule: (rule) =>
      write("setCors", "", async () => {
        await client.send(
          new PutBucketCorsCommand({ Bucket, CORSConfiguration: { CORSRules: [rule] } }),
        );
      }),
  };
  return Object.freeze(store);
}

class StorageTimeout extends Error {
  override readonly name = "TimeoutError";
}

export const errorCode = (xml: string): string | undefined =>
  /<Code>([A-Za-z0-9_.]{1,64})<\/Code>/.exec(xml)?.[1];

const rangeHeader = (range: ByteRange) =>
  "suffix" in range ? `bytes=-${range.suffix}` : `bytes=${range.first}-${range.last ?? ""}`;

/** RFC 6266, with a plain ASCII name for old clients and the real one after it. */
export function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
