/** Links to upload straight to the bucket with. No bytes pass through Igloo. */
import type { completeUpload, requestUploads, UploadsResponse, UploadTarget } from "@igloo/api";
import { isFile, NotFoundError, StorageError } from "@igloo/storage";
import type { z } from "zod";
import { ApiError, invalid } from "./errors.ts";
import type { FileSpace } from "./files.ts";
import { mapLimit, some } from "./util.ts";

const MiB = 1024 * 1024;
const LINK_SECONDS = 6 * 60 * 60;
const PART_BYTES = 64 * MiB;
/** S3's limit for one upload, and ours for one request. */
const MAX_PARTS = 10_000;

export async function startUploads(
  space: FileSpace,
  { files, overwrite }: z.output<typeof requestUploads>,
): Promise<UploadsResponse> {
  if (new Set(files.map((f) => f.path)).size < files.length) {
    throw invalid("files: A path is there twice.");
  }
  const wanted = files.map(({ path, size }) => {
    if (!isFile(path)) throw invalid(`files: ${path} can't be a file's path.`);
    if (space.only !== undefined && path !== space.only) {
      throw invalid(`files: This dataset is the one file ${space.only}.`);
    }
    const partSize = Math.max(PART_BYTES, Math.ceil(size / MAX_PARTS / MiB) * MiB);
    return { path, size, key: space.key(path), partSize, parts: Math.ceil(size / partSize) };
  });
  if (wanted.reduce((sum, file) => sum + file.parts, 0) > MAX_PARTS) {
    throw new ApiError(413, "TooLarge", "These files are too large to start together.", {
      hint: "Upload fewer at a time.",
    });
  }

  if (!overwrite) {
    const there = await mapLimit(wanted, 16, ({ key }) =>
      space.store.head(key).then(
        () => true,
        (error) => {
          if (error instanceof NotFoundError) return false;
          throw error;
        },
      ),
    );
    const taken = wanted.filter((_, i) => there[i]).map((file) => file.path);
    if (taken.length > 0) {
      throw new ApiError(409, "FileExists", `Already there: ${some(taken, 20)}.`, {
        hint: "Choose other names, or ask to overwrite.",
      });
    }
  }

  const expiresAt = new Date(Date.now() + LINK_SECONDS * 1000).toISOString();
  const { store } = space;
  const uploads = await mapLimit(
    wanted,
    8,
    async ({ path, size, key, partSize, parts }): Promise<UploadTarget> => {
      if (size <= PART_BYTES) return { path, url: await store.signPut(key, size, LINK_SECONDS) };
      const id = await store.createMultipart(key);
      const links = Array.from({ length: parts }, (_, i) => i + 1);
      return {
        path,
        multipart: {
          id,
          partSize,
          parts: await mapLimit(links, 8, async (n) => {
            const part = { id, n, size: Math.min(partSize, size - (n - 1) * partSize) };
            return { n, url: await store.signPart(key, part, LINK_SECONDS) };
          }),
        },
      };
    },
  );
  return { uploads, expiresAt };
}

export async function finishUpload(
  space: FileSpace,
  { path, id, parts }: z.output<typeof completeUpload>,
): Promise<void> {
  try {
    await space.store.completeMultipart(space.key(path), id, parts);
  } catch (error) {
    if (!(error instanceof StorageError) || !/Part|Upload|EntityTooSmall/.test(error.code)) {
      throw error;
    }
    throw invalid(
      "This upload can't be finished: a part is missing, or it was finished already.",
      "Start it again.",
    );
  }
}
