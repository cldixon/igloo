/** Signed links that put files straight into the bucket. Their bytes never pass through here. */
import { blobKey, manifestKey, MAX_MANIFEST_BYTES, outboardKey } from "@igloo/lexicon";
import {
  MULTIPART_THRESHOLD_BYTES,
  type CompleteUploadRequest,
  type MultipartUpload,
  type UploadObject,
  type UploadsResponse,
} from "@igloo/lexicon/api";
import { NotFoundError, StorageError, type ObjectStore } from "@igloo/storage";
import { ApiError, invalid } from "../errors.ts";
import type { Instance } from "../instance.ts";
import { reserve, UPLOAD_LINK_SECONDS, writableStore } from "../limits.ts";
import { mapLimit } from "../util.ts";

const MIB = 1024 * 1024;
const MAX_PARTS = 10_000;
/** Each part's link takes work to sign, so this bounds what one request costs. */
const MAX_PARTS_PER_REQUEST = 50_000;
/** S3's limit for one object. */
const MAX_OBJECT_BYTES = 5 * 1024 ** 4;
/** Single PUTs are at most 64 MiB, so an hour is plenty. */
const SINGLE_LINK_SECONDS = 60 * 60;
export const MAX_UPLOADS_PER_REQUEST = 10_000;

/** Whether the bucket has this object already, at the right size. */
export const isThere = async (store: ObjectStore, key: string, size: number): Promise<boolean> =>
  (await sizeAt(store, key)) === size;

function partsOf(size: number): { partSize: number; count: number } {
  if (size <= MULTIPART_THRESHOLD_BYTES) return { partSize: size, count: 1 };
  const partSize = Math.max(64 * MIB, Math.ceil(size / MAX_PARTS / MIB) * MIB);
  return { partSize, count: Math.ceil(size / partSize) };
}

/** The size of what the bucket has at a key, or null. */
async function sizeAt(store: ObjectStore, key: string): Promise<number | null> {
  try {
    return (await store.head(key)).size;
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
}

/**
 * A key made from a hash belongs to those bytes, and published versions of any
 * dataset may use it. So nothing is ever sent there twice unless the bucket
 * checks the hash itself. Otherwise a token for one dataset could spoil a file
 * of another.
 */
const keyTaken = (key: string) =>
  new ApiError(409, "KeyTaken", `The bucket already has something else at ${key}`);

/** Links for one new object: a single PUT, or parts when it is large. */
export async function uploadLinks(
  inst: Instance,
  store: ObjectStore,
  slug: string,
  { key, size, sha256 }: { key: string; size: number; sha256?: string },
): Promise<{ url: string; headers: Record<string, string> } | { upload: MultipartUpload }> {
  if (size <= MULTIPART_THRESHOLD_BYTES) {
    return store.signPut(key, { expiresIn: SINGLE_LINK_SECONDS, size, sha256 });
  }
  const { partSize, count } = partsOf(size);
  const { uploadId } = await store.createMultipart(key);
  await inst.db
    .prepare(
      `INSERT INTO multipart_uploads (id, owner, slug, key, size, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(uploadId, store.connection.owner, slug, key, size, Date.now())
    .run();
  const parts = await mapLimit(
    Array.from({ length: count }, (_, i) => i + 1),
    32,
    async (n) => ({
      n,
      url: await store.signPart(key, uploadId, n, {
        expiresIn: UPLOAD_LINK_SECONDS,
        size: n < count ? partSize : size - partSize * (count - 1),
      }),
    }),
  );
  return { upload: { id: uploadId, partSize, parts } };
}

/** Join an upload's parts. It must have been started here, for this owner, dataset and key. */
export async function completeUpload(
  inst: Instance,
  owner: string,
  { dataset, key, id, parts }: CompleteUploadRequest,
): Promise<void> {
  const store = await writableStore(inst, owner);
  const started = await inst.db
    .prepare(
      "SELECT size FROM multipart_uploads WHERE id = ? AND owner = ? AND slug = ? AND key = ?",
    )
    .bind(id, owner, dataset, key)
    .first<{ size: number }>();
  if (!started) throw new ApiError(404, "NoSuchUpload", "There is no such upload for this dataset");
  // Someone else may have finished the same file meanwhile.
  const already = await sizeAt(store, key);
  if (already !== null) {
    await store.abortMultipart(key, id);
    await forgetUpload(inst, id);
    if (already !== started.size) throw keyTaken(key);
    return;
  }
  try {
    await store.completeMultipart(key, id, parts);
  } catch (error) {
    // Asked twice, after the first answer was lost: it is already joined.
    const joined = error instanceof StorageError && (await isThere(store, key, started.size));
    if (!joined) {
      if (error instanceof StorageError && error.status && error.status < 500) {
        throw new ApiError(400, "IncompleteUpload", `The bucket refused the parts: ${error.code}`);
      }
      throw error;
    }
  }
  await forgetUpload(inst, id);
  if (!(await isThere(store, key, started.size))) {
    await store.delete(key);
    throw new ApiError(400, "WrongSize", `The upload was not the ${started.size} bytes promised`);
  }
}

export async function forgetUpload(inst: Instance, id: string): Promise<void> {
  await inst.db.prepare("DELETE FROM multipart_uploads WHERE id = ?").bind(id).run();
}

const keyOf = (object: UploadObject) =>
  object.kind === "blob"
    ? blobKey(object.sha256)
    : object.kind === "manifest"
      ? manifestKey(object.sha256)
      : outboardKey(object.blake3);

/** `POST /igloo/v1/uploads` */
export async function startUploads(
  inst: Instance,
  owner: string,
  dataset: string,
  objects: UploadObject[],
): Promise<UploadsResponse> {
  if (objects.length > MAX_UPLOADS_PER_REQUEST) {
    throw invalid(`Ask for at most ${MAX_UPLOADS_PER_REQUEST} objects at a time`);
  }
  for (const { kind, size } of objects) {
    if (size > (kind === "manifest" ? MAX_MANIFEST_BYTES : MAX_OBJECT_BYTES)) {
      throw new ApiError(413, "FileTooLarge", `A ${kind} can't be ${size} bytes`);
    }
  }
  const partCount = objects.reduce((sum, { size }) => sum + partsOf(size).count, 0);
  if (partCount > MAX_PARTS_PER_REQUEST) {
    throw invalid("These files need too many parts. Ask for fewer large files at a time.");
  }
  const store = await writableStore(inst, owner);
  const there = await mapLimit(objects, 32, async (object) => {
    const size = await sizeAt(store, keyOf(object));
    const checked = !!object.sha256 && object.size <= MULTIPART_THRESHOLD_BYTES;
    if (size !== null && size !== object.size && !checked) throw keyTaken(keyOf(object));
    return size === object.size;
  });
  await reserve(
    inst,
    store,
    objects.flatMap((o, i) => (there[i] ? [] : [{ key: keyOf(o), size: o.size }])),
  );
  return {
    objects: await mapLimit(objects, 16, async (object, i) => {
      const key = keyOf(object);
      if (there[i]) return { key, exists: true };
      const { size, sha256 } = object;
      return {
        key,
        exists: false,
        ...(await uploadLinks(inst, store, dataset, { key, size, sha256 })),
      };
    }),
  };
}
