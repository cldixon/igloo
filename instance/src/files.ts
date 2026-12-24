/** The files a dataset or a share link gives, and serving them (docs/spec.md, section 2). */
import type { Delivery, FileEntry, FileList } from "@igloo/api";
import { filePath } from "@igloo/api";
import {
  attachment,
  isFolder,
  NotFoundError,
  type ByteRange,
  type ObjectInfo,
  type Store,
} from "@igloo/storage";
import { invalid, notFound } from "./errors.ts";
import { formatOf } from "./preview/format.ts";
import { present, Recent } from "./util.ts";

/**
 * A folder of a store, or one file in it. Every path that comes from outside
 * becomes a key here and nowhere else, so nothing can be reached beyond it.
 */
export class FileSpace {
  constructor(
    readonly store: Store,
    /** "" or ends in "/". */
    private readonly root: string,
    /** The one path there is. */
    readonly only?: string,
  ) {}

  /** For a dataset's prefix, which may be one file's key. */
  static of(store: Store, prefix: string): FileSpace {
    if (isFolder(prefix)) return new FileSpace(store, prefix);
    const name = prefix.lastIndexOf("/") + 1;
    return new FileSpace(store, prefix.slice(0, name), prefix.slice(name));
  }

  /** The same place, showing one file. */
  narrow(path: string): FileSpace {
    this.key(path);
    return new FileSpace(this.store, this.root, path);
  }

  key(path: string): string {
    if (!filePath.safeParse(path).success) throw notFound();
    if (this.only !== undefined && path !== this.only) throw notFound();
    return this.root + path;
  }

  head(path: string): Promise<ObjectInfo> {
    return this.store.head(this.key(path)).catch(missing);
  }

  read(path: string, offset: number, length: number) {
    return this.store.read(this.key(path), offset, length).catch(missing);
  }

  /** Files with their paths as keys. `folder` lists that level only. */
  async page({
    folder,
    cursor,
    limit,
  }: { folder?: string; cursor?: string; limit?: number } = {}): Promise<{
    folders: string[];
    objects: ObjectInfo[];
    cursor?: string;
  }> {
    if (folder !== undefined && !isFolder(folder)) throw invalid('folder: A folder ends in "/".');
    if (this.only !== undefined) return this.onlyPage(this.only, folder);
    const path = (key: string) => key.slice(this.root.length);
    const page = await this.store.list({
      folder: this.root + (folder ?? ""),
      level: folder !== undefined,
      cursor,
      limit,
    });
    return {
      folders: page.folders.map(path),
      objects: page.objects.map((object) => ({ ...object, key: path(object.key) })),
      cursor: page.cursor,
    };
  }

  private async onlyPage(only: string, folder: string | undefined) {
    if (folder !== undefined) {
      if (!only.startsWith(folder)) return { folders: [], objects: [] };
      const below = only.slice(folder.length).split("/");
      if (below.length > 1) return { folders: [`${folder}${below[0]}/`], objects: [] };
    }
    return { folders: [], objects: [{ ...(await this.head(only)), key: only }] };
  }

  /** The path of README.md, in any case. */
  async readme(): Promise<string | undefined> {
    if (this.only !== undefined) return undefined;
    for (const startsWith of ["R", "r"]) {
      const { objects } = await this.store.list({ folder: this.root, startsWith, level: true });
      const found = objects
        .map((object) => object.key.slice(this.root.length))
        .find((name) => name.toLowerCase() === "readme.md");
      if (found) return found;
    }
    return undefined;
  }
}

/** A file that isn't there gets the answer everything missing gets. */
const missing = (error: unknown): never => {
  throw error instanceof NotFoundError ? notFound() : error;
};

export async function listFiles(
  space: FileSpace,
  query: { folder?: string; cursor?: string; limit?: number },
): Promise<FileList> {
  const { folders, objects, cursor } = await space.page(query);
  return {
    ...(query.folder !== undefined && { folders }),
    files: objects.map(({ key, size, etag, lastModified }): FileEntry =>
      present({
        path: key,
        size,
        format: formatOf(key),
        lastModified: lastModified?.toISOString(),
        etag,
      }),
    ),
    ...(cursor && { cursor }),
  };
}

// --- Serving ------------------------------------------------------------------

/** Scripts on any site may read what the caller may read, but never with the owner's cookie. */
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers":
    "accept-ranges, content-disposition, content-length, content-range, etag, last-modified",
};

export const preflight = () =>
  new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "access-control-allow-methods": "GET, HEAD",
      "access-control-allow-headers": "authorization, if-none-match, if-range, range",
      "access-control-max-age": "86400",
    },
  });

/** Also for refusals: a script that may not see why it failed only sees a network error. */
export function withCors(response: Response): Response {
  for (const [name, value] of Object.entries(CORS)) response.headers.set(name, value);
  return response;
}

const LINK_SECONDS = 5 * 60;
/** Files known to be there, so that a query of many ranges asks the bucket once. */
const seen = new Recent<true>(60_000);

export type Serve = { delivery: Delivery; isPublic: boolean };

/** Answer GET or HEAD for one file the caller may read. */
export async function serveFile(
  space: FileSpace,
  path: string,
  req: Request,
  { delivery, isPublic }: Serve,
): Promise<Response> {
  const key = space.key(path);
  const shared = {
    ...CORS,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "cache-control": isPublic ? "no-cache" : "no-store",
  };
  if (req.method === "HEAD") {
    const file = await space.head(path);
    return new Response(null, {
      headers: present({
        ...shared,
        ...asDownload(path),
        "content-length": String(file.size),
        "content-type": safeType(file.contentType),
        etag: file.etag,
        "last-modified": file.lastModified?.toUTCString(),
      }),
    });
  }

  const fromScript =
    req.headers.has("origin") || req.headers.get("sec-fetch-mode")?.toLowerCase() === "cors";
  const query = new URL(req.url).searchParams;
  const asked = query.get("stream") === "1";
  // Many tools send their Authorization header on to wherever they are redirected. The token must
  // not reach the bucket, which would refuse a request signed in two ways anyway. Igloo's own
  // tools don't, and say so.
  const token = req.headers.has("authorization") && query.get("redirect") !== "1";
  if (!fromScript && !asked && !token && delivery !== "stream") {
    const link = await space.store.signGet(key, LINK_SECONDS);
    const id = link.split("?")[0]!;
    if (!seen.get(id)) {
      await space.head(path);
      seen.set(id, true);
    }
    return new Response(null, {
      status: 302,
      headers: {
        ...shared,
        location: link,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }

  const range = parseRange(req.headers.get("range"));
  let res = await space.store.get(key, { range, signal: req.signal }).catch(missing);
  const expected = req.headers.get("if-range");
  if (range && expected && !isSame(expected, res)) {
    // The file changed since the caller got its first part, so it gets all of it.
    await res.body?.cancel();
    res = await space.store.get(key, { signal: req.signal }).catch(missing);
  }
  const etag = res.headers.get("etag") ?? undefined;
  const validators = present({
    etag,
    "last-modified": res.headers.get("last-modified"),
  });
  if (res.status === 416) {
    await res.body?.cancel();
    const { size } = await space.head(path);
    return new Response(null, {
      status: 416,
      headers: { ...shared, "content-range": `bytes */${size}` },
    });
  }
  if (res.status === 200 && etag && matches(req.headers.get("if-none-match"), etag)) {
    await res.body?.cancel();
    return new Response(null, { status: 304, headers: { ...shared, ...validators } });
  }
  return new Response(res.body, {
    status: res.status,
    headers: present({
      ...shared,
      ...asDownload(path),
      ...validators,
      "content-type": safeType(res.headers.get("content-type")),
      "content-length": res.headers.get("content-length"),
      "content-range": res.headers.get("content-range"),
      "content-encoding": res.headers.get("content-encoding"),
    }),
  });
}

/** Bytes from a bucket come from Igloo's own origin here, so a browser may only save them. */
const asDownload = (path: string) => ({
  "content-disposition": attachment(path.split("/").pop()!),
  "content-security-policy": "sandbox",
});

const safeType = (type: string | null | undefined) =>
  type && /^[\w.+-]+\/[\w.+-]+(; ?charset=[\w-]+)?$/.test(type) ? type : "application/octet-stream";

/**
 * One byte range. Undefined means "send it all": no header, several ranges, or
 * one that makes no sense, which HTTP says to ignore.
 */
export function parseRange(header: string | null): ByteRange | undefined {
  const [, first, last] = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header?.trim() ?? "") ?? [];
  if (first) {
    if (!last) return { first: Number(first) };
    return Number(last) < Number(first) ? undefined : { first: Number(first), last: Number(last) };
  }
  return last ? { suffix: Number(last) } : undefined;
}

const isSame = (expected: string, { headers }: Response) =>
  expected.trim() === headers.get("etag") || expected.trim() === headers.get("last-modified");

const matches = (header: string | null, etag: string) =>
  !!header && header.split(",").some((tag) => ["*", etag].includes(tag.trim().replace(/^W\//, "")));
