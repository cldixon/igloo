/**
 * Preparing the next version in the console: files uploaded from the browser or
 * already in the bucket, hashed and measured here from what the bucket holds.
 *
 * A browser can't hash a large file before sending it, so uploads land under
 * `igloo/v1/uploads/` first and move to their content address once hashed.
 */
import {
  blobKey,
  MAX_FILES,
  manifestKey,
  manifestSha256,
  serializeManifest,
  type Column,
} from "@igloo/lexicon";
import { NotFoundError, type ObjectStore } from "@igloo/storage";
import { createHash } from "node:crypto";
import { blake3 } from "@noble/hashes/blake3.js";
import {
  deleteDraft,
  draftFiles,
  fileFromManifest,
  fileToManifest,
  getDataset,
  getDraft,
  insertDraft,
  lastVersion,
  listVersions,
  manifestRefOf,
  putDraftFile,
  setMeta,
  toDraftFile,
  type DraftFileRow,
} from "../db/datasets.ts";
import { ApiError, invalid, notFound } from "../errors.ts";
import { readManifest } from "../gate/manifests.ts";
import type { Instance } from "../instance.ts";
import { release, requireUploads, reserve, writableStore } from "../limits.ts";
import { checkManifestSize, publishVersion } from "../publish/publish.ts";
import type { DraftFile, Published, UploadInstruction } from "../shared/types.ts";
import { describe, mapLimit, sleep, some } from "../util.ts";
import { formatOf, profileFile } from "./profile.ts";
import { completeUpload, forgetUpload, isThere, uploadLinks } from "./uploads.ts";

const STAGING = "igloo/v1/uploads/";
/** Files too large to copy to their content address go here and stay. */
const LARGE = "igloo/v1/files/";
/** BLAKE3 is optional and slow in JavaScript, so only for files where that isn't felt. */
const MAX_BLAKE3_BYTES = 64 * 1024 * 1024;
/** How long an answer waits for hashing before it says "processing". */
const PATIENCE_MS = 5000;
/** Starts at checking one file, over restarts too. */
const MAX_ATTEMPTS = 3;

const uploaded = (file: DraftFileRow) => file.key.startsWith("igloo/v1/");

/** Begin the next version, with the latest version's files or none. Fine if there is one. */
export async function startDraft(
  inst: Instance,
  owner: string,
  slug: string,
  from: "latest" | "empty",
): Promise<void> {
  requireUploads(inst, owner);
  if (!(await getDataset(inst.db, owner, slug))) throw notFound(`dataset called ${slug}`);
  if (await getDraft(inst.db, owner, slug)) return;
  const [latest] = from === "latest" ? await listVersions(inst.db, owner, slug) : [];
  const reader = latest && (await inst.storage.readers.forOwner(owner));
  const manifest = reader && (await readManifest(reader, manifestRefOf(latest!)));
  if (latest && !manifest) {
    throw new ApiError(409, "MissingManifest", "The latest version's manifest can't be read");
  }
  await inst.db.batch([
    insertDraft(inst.db, owner, slug),
    ...(manifest?.value.files ?? []).map(
      (f) => putDraftFile(inst.db, fileFromManifest(owner, slug, f)).statement,
    ),
  ]);
}

export async function discardDraft(inst: Instance, owner: string, slug: string): Promise<void> {
  const files = await draftFiles(inst.db, owner, slug);
  await deleteDraft(inst.db, owner, slug).run();
  for (const file of files) dropUpload(inst, file);
}

/** Links for files picked in the browser. A file at the same path is replaced. */
export async function uploadFiles(
  inst: Instance,
  owner: string,
  slug: string,
  wanted: { path: string; size: number; sha256?: string }[],
): Promise<UploadInstruction[]> {
  const store = await writableStore(inst, owner);
  await requireDraft(inst, owner, slug, wanted);
  const planned = await mapLimit(wanted, 16, async (file) => {
    const id = crypto.randomUUID();
    const exists = !!file.sha256 && (await isThere(store, blobKey(file.sha256), file.size));
    // The bucket checks a hash on a single PUT but not on parts, so a large file
    // is only given its content address after hashing it here.
    const direct = exists || (file.sha256 && file.size <= MAX_BLAKE3_BYTES);
    const key = direct
      ? blobKey(file.sha256!)
      : `${file.size > store.maxCopyBytes ? LARGE : STAGING}${id}`;
    return { ...file, id, exists, key };
  });
  await reserve(
    inst,
    store,
    planned.filter((p) => !p.exists),
  );
  return mapLimit(planned, 16, async (p) => {
    const links = p.exists ? undefined : await uploadLinks(inst, store, slug, p);
    const file = await replaceFile(inst, {
      owner,
      slug,
      path: p.path,
      id: p.id,
      status: p.exists ? "processing" : "uploading",
      key: p.key,
      size: p.size,
      sha256: p.sha256,
      upload_id: links && "upload" in links ? links.upload.id : null,
    });
    // Only the measuring is left to do; the bytes were checked when they came.
    if (p.exists) await patiently(processFile(inst, p.id, { trusted: true }));
    return { file: p.exists ? await getFile(inst, owner, p.id) : file, exists: p.exists, ...links };
  });
}

/** The browser has sent everything. */
export async function finishUpload(
  inst: Instance,
  owner: string,
  slug: string,
  id: string,
  parts?: { n: number; etag: string }[],
): Promise<DraftFile> {
  const row = await fileRow(inst, owner, id);
  if (!row || row.slug !== slug) throw notFound("such upload");
  if (row.status !== "uploading") return toDraftFile(row);
  if (row.upload_id) {
    if (!parts?.length) throw invalid("parts: expected the ETag of every part");
    await completeUpload(inst, owner, { dataset: slug, key: row.key, id: row.upload_id, parts });
  } else {
    const store = await writableStore(inst, owner);
    if (!(await isThere(store, row.key, row.size))) {
      throw new ApiError(400, "NotUploaded", `The bucket doesn't have all of ${row.path} yet`);
    }
  }
  await inst.db
    .prepare("UPDATE draft_files SET status = 'processing', upload_id = NULL WHERE id = ?")
    .bind(id)
    .run();
  await patiently(processFile(inst, id));
  return getFile(inst, owner, id);
}

/**
 * Add files a pipeline already put in the bucket, by key or by folder. They are
 * published where they are, under their name inside the folder.
 */
export async function registerFiles(
  inst: Instance,
  owner: string,
  slug: string,
  { prefix, keys }: { prefix?: string; keys?: string[] },
): Promise<DraftFile[]> {
  requireUploads(inst, owner);
  const lister = await inst.storage.listerForOwner(owner);
  const reader = await inst.storage.readers.forOwner(owner);
  if (!lister || !reader) throw new ApiError(409, "NoStorage", "This account has no storage here");
  const folder = prefix ? `${prefix.replace(/\/+$/, "")}/` : "";
  let objects: { key: string; size: number }[] = [];
  if (keys) {
    objects = await mapLimit(keys, 16, async (key) => {
      try {
        return { key, size: (await reader.head(key)).size };
      } catch (error) {
        if (error instanceof NotFoundError) throw notFound(`file ${key} in the bucket`);
        throw error;
      }
    });
  } else {
    let cursor: string | undefined;
    do {
      const page = await lister.list(folder, cursor);
      objects.push(...page.objects);
      cursor = page.cursor;
      if (objects.length > MAX_FILES) throw invalid(`A version has at most ${MAX_FILES} files`);
    } while (cursor);
  }
  // Igloo's own files, and the empty objects some tools make for folders.
  objects = objects.filter(({ key }) => !key.startsWith("igloo/v1/"));
  if (objects.length === 0) throw notFound(`file under ${folder || "the bucket's root"}`);
  const wanted = objects.map(({ key, size }) => ({
    key,
    size,
    path: folder && key.startsWith(folder) ? key.slice(folder.length) : key,
  }));
  await requireDraft(inst, owner, slug, wanted);
  const added = await mapLimit(wanted, 1, (file) =>
    replaceFile(inst, { owner, slug, status: "processing", ...file }),
  );
  await patiently(Promise.all(added.map(({ id }) => processFile(inst, id))));
  const now = new Map((await draftFiles(inst.db, owner, slug)).map((row) => [row.id, row]));
  return added.flatMap(({ id }) => (now.has(id) ? [toDraftFile(now.get(id)!)] : []));
}

/** Rename a file, or keep what the browser measured in a CSV or JSON file. */
export async function editFile(
  inst: Instance,
  owner: string,
  slug: string,
  id: string,
  change: { path?: string; profile?: { format?: string; rows?: number; schema?: Column[] } },
): Promise<DraftFile> {
  requireUploads(inst, owner);
  const row = await fileRow(inst, owner, id);
  if (!row || row.slug !== slug) throw notFound("such file");
  if (row.status !== "ready") throw new ApiError(409, "NotReady", `${row.path} isn't ready yet`);
  const { path = row.path, profile } = change;
  if (path !== row.path) {
    const taken = await inst.db
      .prepare("SELECT 1 FROM draft_files WHERE owner = ? AND slug = ? AND path = ?")
      .bind(owner, slug, path)
      .first();
    if (taken) throw new ApiError(409, "PathTaken", `There is already a file called ${path}`);
  }
  // A Parquet file's footer was read here; nobody's word replaces it.
  if (profile && row.format === "parquet" && row.schema) {
    throw new ApiError(409, "AlreadyMeasured", "Parquet files are measured by the server");
  }
  await inst.db
    .prepare("UPDATE draft_files SET path = ?, format = ?, rows = ?, schema = ? WHERE id = ?")
    .bind(
      path,
      profile ? (profile.format ?? row.format) : row.format,
      profile ? (profile.rows ?? null) : row.rows,
      profile ? (profile.schema ? JSON.stringify(profile.schema) : null) : row.schema,
      id,
    )
    .run();
  return getFile(inst, owner, id);
}

export async function removeFile(inst: Instance, owner: string, slug: string, id: string) {
  const row = await fileRow(inst, owner, id);
  if (!row || row.slug !== slug) throw notFound("such file");
  await inst.db.prepare("DELETE FROM draft_files WHERE id = ?").bind(id).run();
  dropUpload(inst, row);
}

/** A link for the browser to read a draft's file, to measure or preview it. */
export async function draftFileLink(inst: Instance, owner: string, slug: string, id: string) {
  const row = await fileRow(inst, owner, id);
  const reader = await inst.storage.readers.forOwner(owner);
  if (!row || row.slug !== slug || !reader) throw notFound("such file");
  if (row.status !== "ready") throw new ApiError(409, "NotReady", `${row.path} isn't ready yet`);
  const expiresIn = inst.settings.linkSeconds;
  return {
    url: await reader.signGet(row.key, { expiresIn }),
    expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
}

/** Make the manifest and publish it, the same way a tool does. */
export async function publishDraft(
  inst: Instance,
  owner: string,
  slug: string,
  { private: choice, note }: { private?: boolean; note?: string },
): Promise<Published> {
  const { db } = inst;
  const row = await getDataset(db, owner, slug);
  if (!row) throw notFound(`dataset called ${slug}`);
  const store = await writableStore(inst, owner);
  const files = (await getDraft(db, owner, slug)) ? await draftFiles(db, owner, slug) : [];
  if (files.length === 0) throw new ApiError(409, "NoFiles", "Add at least one file first");
  const waiting = files.filter((f) => f.status !== "ready");
  if (waiting.length > 0) {
    throw new ApiError(409, "NotReady", `Not ready yet: ${some(waiting.map((f) => f.path))}`);
  }
  // Files a pipeline can still write to may have changed since they were hashed.
  await mapLimit(
    files.filter((f) => !uploaded(f) && f.etag),
    16,
    async (f) => {
      const etag = (await store.head(f.key).catch(() => null))?.etag;
      if (etag !== f.etag) {
        throw new ApiError(409, "FileChanged", `${f.path} changed in the bucket; add it again`);
      }
    },
  );

  const publish = async (version: number) => {
    const bytes = serializeManifest({
      igloo: 1,
      owner,
      dataset: slug,
      version,
      createdAt: new Date().toISOString(),
      files: files.map(fileToManifest),
    });
    const manifest = { sha256: await manifestSha256(bytes), size: bytes.length };
    checkManifestSize(inst, manifest);
    const key = manifestKey(manifest.sha256);
    await reserve(inst, store, [{ key, size: bytes.length }]);
    await store.put(key, bytes, { contentType: "application/json" });
    return publishVersion(inst, owner, {
      dataset: slug,
      private: choice ?? row.private !== 0,
      manifest,
      note,
    });
  };
  const next = ((await lastVersion(db, owner, slug))?.number ?? 0) + 1;
  const published = await publish(next).catch((error) => {
    // The PDS knew of versions this database didn't. It does now.
    if (!(error instanceof ApiError) || error.code !== "VersionConflict") throw error;
    return publish(error.details.expected as number);
  });
  await deleteDraft(db, owner, slug).run();
  return published;
}

// --- Hashing and measuring ---

/** Pick up what was being processed when the server last stopped. Ends when all of it is done. */
export async function resumeProcessing(inst: Instance): Promise<void> {
  const { results } = await inst.db
    .prepare("SELECT id FROM draft_files WHERE status = 'processing'")
    .all<{ id: string }>();
  await Promise.all(results.map(({ id }) => processFile(inst, id)));
}

/** Never rejects: a failure is noted on the file. */
function processFile(inst: Instance, id: string, { trusted = false } = {}): Promise<void> {
  const running = inst.processing.get(id);
  if (running) return running;
  const job = inst.jobs.add(async () => {
    // Counted first: a file that brings the server down mustn't do it forever.
    const row = await inst.db
      .prepare(
        "UPDATE draft_files SET attempts = attempts + 1 WHERE id = ? AND status = 'processing' RETURNING *",
      )
      .bind(id)
      .first<DraftFileRow>();
    if (!row) return;
    try {
      if (row.attempts > MAX_ATTEMPTS) {
        throw new ApiError(
          413,
          "TooLargeToCheck",
          "The server couldn't finish checking this file. If it is very large, publish it with the igloo command line, which checks it on your computer.",
        );
      }
      await measure(inst, row, trusted);
    } catch (error) {
      console.warn(`Couldn't process a file of ${row.slug}: ${describe(error)}`);
      await inst.db
        .prepare("UPDATE draft_files SET status = 'failed', error = ? WHERE id = ?")
        .bind(
          error instanceof ApiError
            ? error.message
            : error instanceof NotFoundError
              ? "The file is no longer in the bucket"
              : "The bucket couldn't be read. Try again.",
          id,
        )
        .run();
    }
  });
  const done = job.finally(() => inst.processing.delete(id));
  inst.processing.set(id, done);
  return done;
}

async function measure(inst: Instance, row: DraftFileRow, trusted: boolean): Promise<void> {
  const reader = await inst.storage.readers.forOwner(row.owner);
  if (!reader) throw new ApiError(409, "NoStorage", "This account has no storage here");
  const { size, etag } = await reader.head(row.key);
  if (size !== row.size) throw new ApiError(400, "WrongSize", "The file changed size");

  let { sha256, blake3: root, key } = row;
  if (!trusted || !sha256) {
    const hashes = await hashObject(await reader.get(key), size);
    if (sha256 && sha256 !== hashes.sha256) {
      const store = uploaded(row) && (await writableStore(inst, row.owner));
      if (store) await store.delete(key);
      throw new ApiError(400, "WrongHash", "The upload didn't arrive intact. Send it again.");
    }
    ({ sha256, blake3: root } = hashes);
  }
  if (key.startsWith(STAGING)) {
    const store = await writableStore(inst, row.owner);
    const address = blobKey(sha256);
    if (!(await isThere(store, address, size))) await store.copy(key, address);
    await store.delete(key);
    await countAs(inst, row.owner, key, address, size);
    key = address;
  }
  const profile = await profileFile(reader, key, size, row.path);
  await inst.db
    .prepare(
      `UPDATE draft_files SET status = 'ready', error = NULL, key = ?, sha256 = ?, blake3 = ?,
         format = ?, rows = ?, schema = ?, etag = ? WHERE id = ?`,
    )
    .bind(
      key,
      sha256,
      root,
      profile.format,
      profile.rows ?? null,
      profile.schema ? JSON.stringify(profile.schema) : null,
      etag ?? null,
      row.id,
    )
    .run();
}

async function hashObject(
  object: { body: ReadableStream<Uint8Array> },
  size: number,
): Promise<{ sha256: string; blake3: string | null }> {
  const sha = createHash("sha256");
  const root = size <= MAX_BLAKE3_BYTES ? blake3.create() : null;
  let seen = 0;
  for await (const chunk of object.body as unknown as AsyncIterable<Uint8Array>) {
    sha.update(chunk);
    root?.update(chunk);
    seen += chunk.byteLength;
  }
  if (seen !== size) throw new Error("The file ended early");
  return {
    sha256: sha.digest("hex"),
    blake3: root ? Buffer.from(root.digest()).toString("hex") : null,
  };
}

/** The quota follows an upload to its new address. */
async function countAs(inst: Instance, owner: string, from: string, to: string, size: number) {
  const counted = await inst.db
    .prepare("SELECT 1 FROM objects WHERE owner = ? AND key = ?")
    .bind(owner, from)
    .first();
  if (!counted) return;
  await inst.db.batch([
    inst.db
      .prepare("INSERT OR IGNORE INTO objects (owner, key, size, reserved_at) VALUES (?, ?, ?, ?)")
      .bind(owner, to, size, Date.now()),
    inst.db.prepare("DELETE FROM objects WHERE owner = ? AND key = ?").bind(owner, from),
  ]);
}

// --- Rows ---

function fileRow(inst: Instance, owner: string, id: string) {
  return inst.db
    .prepare("SELECT * FROM draft_files WHERE owner = ? AND id = ?")
    .bind(owner, id)
    .first<DraftFileRow>();
}

async function getFile(inst: Instance, owner: string, id: string): Promise<DraftFile> {
  const row = await fileRow(inst, owner, id);
  if (!row) throw notFound("such file"); // Replaced or removed meanwhile.
  return toDraftFile(row);
}

/** Make sure there is a draft with room for these files. */
async function requireDraft(
  inst: Instance,
  owner: string,
  slug: string,
  adding: { path: string }[],
) {
  if (new Set(adding.map((f) => f.path)).size !== adding.length) {
    throw invalid("Two of the files have the same path");
  }
  await startDraft(inst, owner, slug, "latest");
  const paths = new Set((await draftFiles(inst.db, owner, slug)).map((f) => f.path));
  for (const { path } of adding) paths.add(path);
  if (paths.size > MAX_FILES) throw invalid(`A version has at most ${MAX_FILES} files`);
}

async function replaceFile(
  inst: Instance,
  file: Parameters<typeof putDraftFile>[1],
): Promise<DraftFile> {
  const old = await inst.db
    .prepare("SELECT * FROM draft_files WHERE owner = ? AND slug = ? AND path = ?")
    .bind(file.owner, file.slug, file.path)
    .first<DraftFileRow>();
  const { id, statement } = putDraftFile(inst.db, file);
  await statement.run();
  if (old) dropUpload(inst, old);
  return getFile(inst, file.owner, id);
}

/**
 * Clean up after an upload nobody wants any more. Content-addressed blobs stay,
 * since another version may use the same one. Anything this misses is swept.
 */
function dropUpload(inst: Instance, file: DraftFileRow): void {
  if (!file.key.startsWith(STAGING) && !file.upload_id) return;
  void inst.background.run("Cleaning up an upload", async () => {
    const store = await writableStore(inst, file.owner);
    if (file.upload_id) {
      await store.abortMultipart(file.key, file.upload_id);
      await forgetUpload(inst, file.upload_id);
    }
    if (file.key.startsWith(STAGING)) {
      await store.delete(file.key);
      await release(inst, file.owner, file.key);
    }
  });
}

function patiently(work: Promise<unknown>): Promise<unknown> {
  return Promise.race([work, sleep(PATIENCE_MS)]);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Remove uploads that were started and never finished. Runs once a day. */
export async function sweepUploads(inst: Instance): Promise<void> {
  const { results } = await inst.db.prepare("SELECT did FROM accounts").all<{ did: string }>();
  const old = Date.now() - 2 * DAY_MS;
  for (const { did } of results) {
    const store = await inst.storage.forOwner(did);
    const lister = await inst.storage.listerForOwner(did);
    if (!store || !lister || store.connection.readOnly) continue;
    const stale = await inst.db
      .prepare("SELECT id, key FROM multipart_uploads WHERE owner = ? AND created_at < ?")
      .bind(did, old)
      .all<{ id: string; key: string }>();
    for (const { id, key } of stale.results) {
      await store.abortMultipart(key, id);
      await forgetUpload(inst, id);
    }
    let cursor: string | undefined;
    do {
      const page = await lister.list(STAGING, cursor);
      for (const { key, lastModified } of page.objects) {
        if (!lastModified || lastModified.getTime() > old) continue;
        const wanted = await inst.db
          .prepare("SELECT 1 FROM draft_files WHERE owner = ? AND key = ?")
          .bind(did, key)
          .first();
        if (!wanted) await store.delete(key);
      }
      cursor = page.cursor;
    } while (cursor);
  }
}
