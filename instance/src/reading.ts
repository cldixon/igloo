/**
 * Reading a dataset, for everything that does: the API, share links, the plain
 * addresses of files and MCP. Whether the caller may is decided here, before
 * anything else is looked up.
 */
import type { DatasetDetail, FileList, Preview } from "@igloo/api";
import type { SqlDatabase } from "@igloo/platform";
import { InvalidKeyError, StorageError } from "@igloo/storage";
import { canWrite, requireRead, type Caller } from "./auth/caller.ts";
import type { Buckets } from "./buckets.ts";
import { countFiles } from "./counting.ts";
import type { DatasetRow, Datasets } from "./datasets.ts";
import { ApiError, notFound } from "./errors.ts";
import { listFiles, serveFile } from "./files.ts";
import { preview } from "./preview/index.ts";
import { openShare } from "./shares.ts";
import { Slots } from "./util.ts";

/** Something the caller has been allowed to read. Only `dataset` and `share` make one. */
export type Opened = {
  readonly row: DatasetRow;
  readonly caller: Caller;
  readonly shared?: true;
  /** A share of one file: nothing else in the dataset exists. */
  readonly onlyFile?: string;
};

export class Reading {
  /** Previews hold megabytes each while they are made. */
  private readonly previews = new Slots(4);

  constructor(
    private readonly db: SqlDatabase,
    private readonly datasets: Datasets,
    private readonly buckets: Buckets,
  ) {}

  async dataset(slug: string, caller: Caller): Promise<Opened> {
    return { row: requireRead(caller, await this.datasets.find(slug)), caller };
  }

  /** Whoever has the link is a visitor, whatever else they are. */
  async share(secret: string): Promise<Opened> {
    const found = await openShare(this.db, secret);
    if (!found) throw notFound();
    return {
      row: found.dataset,
      caller: { kind: "anyone" },
      shared: true,
      ...(found.path !== undefined && { onlyFile: found.path }),
    };
  }

  async detail(opened: Opened): Promise<DatasetDetail> {
    const { row, caller, onlyFile } = opened;
    if (onlyFile === undefined) return this.datasets.detail(row, caller);
    // The README and the numbers are about files this link doesn't give.
    const { stats: _, ...dataset } = await this.datasets.show(row, caller);
    const stats = await this.inside(opened, ({ space }) => countFiles(space));
    return { ...dataset, stats, onlyFile };
  }

  files(opened: Opened, query: Parameters<typeof listFiles>[1]): Promise<FileList> {
    return this.inside(opened, ({ space }) => listFiles(space, query));
  }

  preview(opened: Opened, path: string, rows: number): Promise<Preview> {
    return this.inside(opened, ({ space }) => this.previews.run(() => preview(space, path, rows)));
  }

  serve(opened: Opened, path: string, req: Request): Promise<Response> {
    const isPublic = opened.row.public === 1 && !opened.shared;
    return this.inside(opened, ({ space, delivery }) =>
      serveFile(space, path, req, { delivery, isPublic }),
    );
  }

  /** Run something in the dataset's files, telling what went wrong as far as the caller may know. */
  async inside<T>(
    { row, caller, onlyFile }: Opened,
    work: (at: Awaited<ReturnType<Datasets["space"]>>) => Promise<T>,
  ): Promise<T> {
    try {
      const { space, delivery } = await this.datasets.space(row);
      return await work({
        space: onlyFile === undefined ? space : space.narrow(onlyFile),
        delivery,
      });
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      if (error instanceof InvalidKeyError) throw notFound();
      throw canWrite(caller, row)
        ? await storageFailed(this.buckets, row.bucket, error)
        : new ApiError(502, "StorageFailed", "The files can't be reached at the moment.", {
            hint: "Try again later.",
          });
    }
  }
}

/** For callers who may know about the bucket. */
export async function storageFailed(
  buckets: Buckets,
  bucket: string,
  error: unknown,
): Promise<ApiError> {
  if (error instanceof StorageError && error.code === "ReadOnly") return readOnly(bucket);
  const { message, hint } = await buckets.problem(bucket, error);
  return new ApiError(502, "StorageFailed", message, { hint });
}

export const readOnly = (bucket: string) =>
  new ApiError(409, "ReadOnly", `The bucket ${bucket} is connected read-only.`, {
    hint: "Its owner can allow writing under Buckets.",
  });
