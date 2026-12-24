/** Serves the links that signed-links.ts makes, straight from the Worker's bucket. */
import { attachment } from "./objects.ts";
import { fromR2, type R2BucketLike, type R2RangeLike } from "./r2.ts";
import type { LinkSigner } from "./signed-links.ts";

const HEADERS = {
  // Links are bearer credentials, given to whoever may use them from anywhere.
  "access-control-allow-origin": "*",
  "access-control-expose-headers":
    "accept-ranges, content-disposition, content-length, content-range, etag",
  "cache-control": "private, no-store",
  // The console has the same origin: never let a page in a dataset run there.
  "content-security-policy": "sandbox; default-src 'none'",
  "x-content-type-options": "nosniff",
};

const fail = (status: number, error: string, message: string, headers = {}) =>
  new Response(JSON.stringify({ error, message }), {
    status,
    headers: { ...HEADERS, "content-type": "application/json", ...headers },
  });

export async function serveLink(
  bucket: R2BucketLike,
  signer: LinkSigner,
  request: Request,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...HEADERS,
        "access-control-allow-methods": "GET, HEAD, PUT, OPTIONS",
        "access-control-allow-headers":
          request.headers.get("access-control-request-headers") ?? "content-type, range",
        "access-control-max-age": "86400",
      },
    });
  }
  const grant = await signer.verify(new URL(request.url));
  const reads = request.method === "GET" || request.method === "HEAD";
  if (!grant || (grant.op === "get" ? !reads : request.method !== "PUT")) {
    await request.body?.cancel();
    return fail(403, "LinkRefused", "This link is wrong, has expired, or is for something else");
  }

  if (grant.op === "get") return read(bucket, grant, request);

  const length = request.headers.get("content-length");
  if (length === null) return fail(411, "MissingLength", "Say how long the upload is");
  if (grant.size !== undefined && Number(length) !== grant.size) {
    await request.body?.cancel();
    return fail(400, "WrongSize", `This link takes exactly ${grant.size} bytes`);
  }
  // R2 knows the length of a request's body, and refuses one that ends early.
  const body = request.body ?? new Uint8Array();
  try {
    const etag =
      grant.op === "put"
        ? (await bucket.put(grant.key, body, { sha256: grant.sha256 })).httpEtag
        : `"${(await bucket.resumeMultipartUpload(grant.key, grant.upload).uploadPart(grant.n, body)).etag}"`;
    return new Response(null, { headers: { ...HEADERS, etag } });
  } catch (error) {
    const { code, status } = fromR2(grant.op, grant.key, error);
    return fail(status ?? 503, code, "The bucket refused this upload");
  }
}

async function read(
  bucket: R2BucketLike,
  grant: { key: string; filename?: string; type?: string },
  request: Request,
): Promise<Response> {
  const missing = () => fail(404, "NoSuchKey", "The bucket doesn't have this file any more");
  const headers = (object: { httpEtag: string }): Record<string, string> => ({
    ...HEADERS,
    "accept-ranges": "bytes",
    "content-type": grant.type ?? "application/octet-stream",
    "content-disposition": grant.filename === undefined ? "attachment" : attachment(grant.filename),
    etag: object.httpEtag,
  });
  if (request.method === "HEAD") {
    const object = await bucket.head(grant.key);
    if (!object) return missing();
    return new Response(null, {
      headers: { ...headers(object), "content-length": String(object.size) },
    });
  }
  let range = rangeOf(request.headers.get("range"));
  const ifRange = request.headers.get("if-range");
  if (range && ifRange && (await bucket.head(grant.key))?.httpEtag !== ifRange) range = undefined;
  try {
    const object = await bucket.get(grant.key, { range });
    if (!object) return missing();
    if (!range) return new Response(object.body, { headers: headers(object) });
    const { size } = object;
    const offset = "suffix" in range ? Math.max(0, size - range.suffix) : range.offset!;
    const length = Math.min(("length" in range && range.length) || Infinity, size - offset);
    if (length <= 0) throw new Error("Nothing there (10039)");
    return new Response(object.body, {
      status: 206,
      headers: {
        ...headers(object),
        "content-range": `bytes ${offset}-${offset + length - 1}/${size}`,
      },
    });
  } catch (error) {
    const { code, status } = fromR2("get", grant.key, error);
    if (status !== 416) return fail(status ?? 503, code, "The bucket couldn't be read");
    const size = (await bucket.head(grant.key))?.size ?? 0;
    return fail(416, code, "The file is shorter than that", { "content-range": `bytes */${size}` });
  }
}

/** One range. Anything else is ignored, as HTTP says to. */
function rangeOf(header: string | null): R2RangeLike | undefined {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "") ?? [];
  if (first) {
    if (!last) return { offset: Number(first) };
    if (Number(last) < Number(first)) return undefined;
    return { offset: Number(first), length: Number(last) - Number(first) + 1 };
  }
  return last ? { suffix: Number(last) } : undefined;
}
