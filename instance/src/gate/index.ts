/**
 * The gate: the only way to an owner's files for anyone else. README.md in
 * this directory states its rules, and gate.test.ts shows each of them.
 *
 * It is kept apart from the rest of the instance. It is given a lookup of what
 * is published, storage it can only read by key, a way to find an owner's PDS,
 * and the permission check. It can't list a bucket, write anything or see a
 * draft, a session or a credential.
 */
import {
  manifestKey,
  parseRef,
  spaceUri,
  usableOutboard,
  type DatasetRecord,
  type Manifest,
  type ManifestFile,
  type ManifestRef,
  type Ref,
  type VersionRecord,
} from "@igloo/lexicon";

import {
  GATE_NOT_FOUND,
  MAX_LINKED_FILES,
  MAX_LINKS_BODY_BYTES,
  linksRequest,
  type GateInfo,
  type LinksResponse,
} from "@igloo/lexicon/api";
import type { checkDelegation } from "@igloo/spaces";
import type { ObjectReader, ReaderSource } from "@igloo/storage";
import { Hono, type Context } from "hono";
import { ManifestCache } from "./manifests.ts";
import { parseRange } from "./range.ts";

/** Everything the gate may know about a dataset. Drafts and unpublished versions aren't in it. */
export type PublishedDataset = {
  private: boolean;
  /** The Space's address as the PDS gave it, for a private dataset. */
  space?: string;
  /**
   * Read what was published. Called only once reading is allowed: doing this
   * work for a private dataset first would make its refusal slower than the
   * one for a dataset that doesn't exist.
   */
  load(): Promise<PublishedRecords | null>;
};

export type PublishedRecords = {
  /** The records are passed on exactly as published. */
  record: DatasetRecord;
  /** Newest first. */
  versions: { version: number; manifest: ManifestRef; record: VersionRecord }[];
};

export type GateDecision = {
  /** Always a real DID and a valid slug. Malformed requests aren't logged. */
  owner: string;
  dataset: string;
  action: "links" | "file" | "manifest" | "dataset";
  allowed: boolean;
  /** For the log only; the caller is never told. */
  reason?: string;
  reader?: string;
  version?: number;
  files?: number;
};

export type GateDeps = {
  /** Null unless the dataset is published and may be served. */
  published(owner: string, dataset: string): Promise<PublishedDataset | null>;
  readers: ReaderSource;
  /** The PDS from the owner's DID document. */
  resolvePds(did: string): Promise<string>;
  checkDelegation: typeof checkDelegation;
  info(): Promise<GateInfo>;
  log(decision: GateDecision): void;
  linkSeconds: number;
  /** Send file bytes through this server instead of redirecting to the bucket. */
  stream: boolean;
  cacheBytes?: number;
};

export type GateBindings = {
  /**
   * Count links against the caller's allowance; answers with the seconds to
   * wait when it is used up. Signing takes real work, and one request can ask
   * for thousands.
   */
  spend?(links: number): number;
};

/** The spec's limit for a link, whatever the setting says. */
const MAX_LINK_SECONDS = 3600;
/** Signed between pauses, so that a long list doesn't hold up everyone else. */
const SIGN_BATCH = 100;

/** Thrown for every refusal. Only the log sees the reason. */
class Refused extends Error {
  constructor(
    readonly reason: string,
    readonly reader?: string,
  ) {
    super(reason);
  }
}

const HEADERS = {
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
};

/** The one refusal. It takes nothing, so it can't differ. */
const refusal = () =>
  new Response(JSON.stringify(GATE_NOT_FOUND), {
    status: 404,
    headers: { ...HEADERS, "content-type": "application/json" },
  });

const answer = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { ...HEADERS, "content-type": "application/json" },
  });

/**
 * The one other answer that isn't a yes. It is given before a dataset is looked
 * up, or after reading it was allowed, so it says nothing about what exists.
 */
export const tooMany = (seconds: number) =>
  new Response(
    JSON.stringify({
      error: "RateLimited",
      message: `Too many requests. Try again in ${seconds} s.`,
    }),
    {
      status: 429,
      headers: {
        ...HEADERS,
        "content-type": "application/json",
        "retry-after": String(seconds),
        "access-control-expose-headers": "retry-after",
      },
    },
  );

type Selected = {
  reader: ObjectReader;
  manifest: Manifest;
  record: DatasetRecord;
  entry: PublishedRecords["versions"][0];
};

export function createGate(deps: GateDeps): Hono<{ Bindings: GateBindings }> {
  const manifests = new ManifestCache(deps.cacheBytes);
  const linkSeconds = Math.min(deps.linkSeconds, MAX_LINK_SECONDS);
  const gate = new Hono<{ Bindings: GateBindings }>().basePath("/igloo/v1");

  /** Decide, log the decision, and answer. Anything that goes wrong is the same refusal. */
  async function decide(
    base: Pick<GateDecision, "owner" | "dataset" | "action">,
    work: (note: (more: Partial<GateDecision>) => void) => Promise<Response>,
  ): Promise<Response> {
    const decision: GateDecision = { ...base, allowed: true };
    try {
      return await work((more) => Object.assign(decision, more));
    } catch (error) {
      decision.allowed = false;
      if (error instanceof Refused) {
        decision.reason = error.reason;
        if (error.reader) decision.reader = error.reader;
      } else {
        // Storage messages quote bucket keys, so keep to the kind of error.
        const { name, code } = error as { name?: string; code?: string };
        decision.reason = `Failed: ${[name, code].filter(Boolean).join(" ") || "unknown"}`;
      }
      return refusal();
    } finally {
      deps.log(decision);
    }
  }

  /** The version asked for, with its manifest checked. Permission comes before this. */
  async function select(
    owner: string,
    dataset: string,
    found: PublishedDataset,
    ref: Ref,
  ): Promise<Selected> {
    const records = await found.load();
    if (!records) throw new Refused("NoSuchDataset"); // Unpublished a moment ago.
    const { record, versions } = records;
    const entry = versions.find((v, i) =>
      ref.kind === "manifest"
        ? v.manifest.sha256 === ref.sha256
        : ref.kind === "version"
          ? v.version === ref.version
          : i === 0,
    );
    if (!entry) throw new Refused("NoSuchVersion");
    const reader = await deps.readers.forOwner(owner);
    if (!reader || reader.connection.owner !== owner) throw new Refused("NoStorage");
    const manifest = await manifests.get(reader, entry.manifest);
    if (!manifest) throw new Refused("BadManifest");
    // A hash proves the bytes, not whose they are.
    const { value } = manifest;
    if (value.owner !== owner || value.dataset !== dataset || value.version !== entry.version) {
      throw new Refused("ForeignManifest");
    }
    return { reader, manifest: value, record, entry };
  }

  /** Ask the owner's PDS whether the token's holder may read. Nothing is remembered. */
  async function permission(
    owner: string,
    dataset: string,
    found: PublishedDataset | null,
    delegationToken: string | undefined,
  ): Promise<{ found: PublishedDataset; reader?: string }> {
    if (found && !found.private) return { found };
    if (!delegationToken) throw new Refused(found ? "NoToken" : "NoSuchDataset");
    if (!(await deps.readers.forOwner(owner))) throw new Refused("NoSuchOwner");
    // Asked for datasets that don't exist too: skipping it would answer faster,
    // and so tell a stranger which private names are real.
    const result = await deps.checkDelegation({
      ownerDid: owner,
      ownerPds: await deps.resolvePds(owner),
      space: found?.space ?? spaceUri(owner, dataset),
      delegationToken,
    });
    if (!result.ok) {
      throw new Refused(result.code ? `${result.reason}: ${result.code}` : result.reason);
    }
    if (!found) throw new Refused("NoSuchDataset", result.reader);
    return { found, reader: result.reader };
  }

  gate.use("*", async (c, next) => {
    if (c.req.method !== "OPTIONS") return next();
    return new Response(null, {
      status: 204,
      headers: {
        ...HEADERS,
        "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
        "access-control-allow-headers": "content-type, range",
        "access-control-max-age": "86400",
      },
    });
  });

  gate.get("/info", async () => answer(await deps.info()));

  gate.post("/links", async (c) => {
    const request = await readLinksRequest(c.req.raw);
    if (!request) return refusal();
    const { owner, dataset, files: wanted, outboards } = request;
    return decide({ owner, dataset, action: "links" }, async (note) => {
      const { found, reader } = await permission(
        owner,
        dataset,
        await deps.published(owner, dataset),
        request.delegationToken,
      );
      note({ reader, files: wanted === "*" ? undefined : wanted.length });
      const ref: Ref = request.manifest
        ? { kind: "manifest", sha256: request.manifest }
        : request.version
          ? { kind: "version", version: request.version }
          : { kind: "latest" };
      const selected = await select(owner, dataset, found, ref);
      const { manifest, record, entry, reader: storage } = selected;
      note({ version: entry.version });

      const chosen =
        wanted === "*" ? manifest.files.slice(0, MAX_LINKED_FILES) : pick(manifest.files, wanted);
      note({ files: chosen.length });

      const wait = c.env?.spend?.(chosen.length + 1) ?? 0;
      if (wait > 0) {
        note({ allowed: false, reason: "RateLimited" });
        return tooMany(wait);
      }

      const expiresAt = new Date(Date.now() + linkSeconds * 1000);
      // Many paths can share one object, and a request can repeat a path.
      const signed = new Map<string, string>();
      const sign = async (key: string) => {
        let url = signed.get(key);
        if (!url) {
          if (signed.size % SIGN_BATCH === SIGN_BATCH - 1) await new Promise(setImmediate);
          signed.set(key, (url = await storage.signGet(key, { expiresIn: linkSeconds })));
        }
        return url;
      };
      const files: LinksResponse["files"] = [];
      for (const { path, sha256, size, key, ...file } of chosen) {
        const outboard = outboards && usableOutboard({ size, ...file });
        files.push({
          path,
          sha256,
          size,
          url: await sign(key),
          ...(outboard && { outboardUrl: await sign(outboard.key) }),
        });
      }
      return answer({
        expiresAt: expiresAt.toISOString(),
        dataset: record,
        version: entry.record,
        manifest: { ...entry.manifest, url: await sign(manifestKey(entry.manifest.sha256)) },
        files,
        ...(wanted === "*" && manifest.files.length > chosen.length && { truncated: true }),
      } satisfies LinksResponse);
    });
  });

  /** The plain-URL routes serve public datasets only. */
  async function publicDataset(owner: string, dataset: string): Promise<PublishedDataset> {
    const found = await deps.published(owner, dataset);
    if (!found) throw new Refused("NoSuchDataset");
    if (found.private) throw new Refused("Private");
    return found;
  }

  gate.get("/files/*", async (c) => {
    const [owner, dataset, ref, ...path] = segments(c, "files") ?? [];
    const target = parseTarget(owner, dataset, ref);
    if (!target || path.length === 0) return refusal();
    return decide({ ...target, action: "file" }, async (note) => {
      note({ files: 1 });
      const found = await publicDataset(target.owner, target.dataset);
      const { reader, manifest, entry } = await select(
        target.owner,
        target.dataset,
        found,
        target.ref,
      );
      note({ version: entry.version });
      const [file] = pick(manifest.files, [path.join("/")]);
      return c.req.method === "HEAD"
        ? new Response(null, { headers: fileHeaders(file!) })
        : deps.stream || c.req.query("stream") === "1"
          ? streamFile(reader, file!, c.req.raw)
          : new Response(null, {
              status: 302,
              headers: {
                ...HEADERS,
                location: await reader.signGet(file!.key, {
                  expiresIn: linkSeconds,
                  filename: path.at(-1)!,
                  contentType: "application/octet-stream",
                }),
              },
            });
    });
  });

  gate.get("/manifests/*", async (c) => {
    const parts = segments(c, "manifests") ?? [];
    const target = parts.length === 3 && parseTarget(parts[0], parts[1], parts[2]);
    if (!target) return refusal();
    return decide(
      { owner: target.owner, dataset: target.dataset, action: "manifest" },
      async (note) => {
        const found = await publicDataset(target.owner, target.dataset);
        const { reader, entry } = await select(target.owner, target.dataset, found, target.ref);
        note({ version: entry.version });
        const { bytes } = (await manifests.get(reader, entry.manifest))!;
        return new Response(c.req.method === "HEAD" ? null : bytes, {
          headers: {
            ...HEADERS,
            "content-type": "application/json",
            "content-length": String(bytes.length),
            etag: `"${entry.manifest.sha256}"`,
            "access-control-expose-headers": "content-length, etag",
          },
        });
      },
    );
  });

  // Two segments after "datasets"; the tool API's /datasets has none.
  gate.get("/datasets/:owner/:dataset", async (c) => {
    const parts = segments(c, "datasets") ?? [];
    const target = parts.length === 2 && parseTarget(parts[0], parts[1], "latest");
    if (!target) return refusal();
    return decide({ owner: target.owner, dataset: target.dataset, action: "dataset" }, async () => {
      const found = await publicDataset(target.owner, target.dataset);
      const records = await found.load();
      if (!records) throw new Refused("NoSuchDataset");
      return answer({ dataset: records.record, versions: records.versions.map((v) => v.record) });
    });
  });

  gate.notFound(() => refusal());
  gate.onError(() => refusal());
  return gate;
}

async function readLinksRequest(req: Request) {
  try {
    if (Number(req.headers.get("content-length") ?? 0) > MAX_LINKS_BODY_BYTES) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (req.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_LINKS_BODY_BYTES) return null;
      chunks.push(chunk);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const result = linksRequest.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** The decoded path segments after `/<route>/`, or null if they don't decode. */
function segments(c: Context, route: string): string[] | null {
  const { pathname } = new URL(c.req.url);
  try {
    return pathname
      .slice(pathname.indexOf(`/${route}/`) + route.length + 2)
      .split("/")
      .map(decodeURIComponent);
  } catch {
    return null;
  }
}

function parseTarget(owner = "", dataset = "", ref = "") {
  const parsed = parseRef(ref);
  // The links schema holds the rules for owners and names; use the same ones.
  const names = linksRequest.pick({ owner: true, dataset: true }).safeParse({ owner, dataset });
  return names.success && parsed ? { ...names.data, ref: parsed } : null;
}

/** The files at these paths, in the order asked for. Files are sorted by path only in UTF-8 order. */
function pick(files: ManifestFile[], paths: string[]): ManifestFile[] {
  if (paths.length === 0) return [];
  const wanted = new Set(paths);
  const byPath = new Map(files.flatMap((f) => (wanted.has(f.path) ? [[f.path, f] as const] : [])));
  return paths.map((path) => {
    const file = byPath.get(path);
    if (!file) throw new Refused("NoSuchFile");
    return file;
  });
}

function fileHeaders(file: ManifestFile): Record<string, string> {
  const name = file.path.split("/").at(-1)!;
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return {
    ...HEADERS,
    "content-type": "application/octet-stream",
    "content-length": String(file.size),
    "accept-ranges": "bytes",
    etag: `"${file.sha256}"`,
    // These bytes come from the console's own origin: never let a page in a
    // dataset run there.
    "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    "content-security-policy": "sandbox; default-src 'none'",
    "access-control-expose-headers":
      "accept-ranges, content-disposition, content-length, content-range, etag",
  };
}

async function streamFile(reader: ObjectReader, file: ManifestFile, req: Request) {
  const headers = fileHeaders(file);
  const ifRange = req.headers.get("if-range");
  const range =
    ifRange === null || ifRange === headers.etag
      ? parseRange(req.headers.get("range"), file.size)
      : null;
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { ...HEADERS, "content-range": `bytes */${file.size}` },
    });
  }
  const object = await reader.get(file.key, range ? { range } : {});
  if (object.size !== file.size) {
    await object.body.cancel();
    throw new Refused("ChangedFile");
  }
  if (range) {
    headers["content-length"] = String(range.length);
    headers["content-range"] =
      `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`;
  }
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
