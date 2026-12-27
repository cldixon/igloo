/** Datasets: names for folders of a bucket. Making or forgetting one touches no file. */
import type { createDataset, Dataset, DatasetDetail, Problem, updateDataset } from "@igloo/api";
import type { SqlDatabase } from "@igloo/platform";
import { isFolder, isKey } from "@igloo/storage";
import type { z } from "zod";
import { canRead, canWrite, type Caller } from "./auth/caller.ts";
import type { Buckets } from "./buckets.ts";
import type { Counter } from "./counting.ts";
import { ApiError, invalid } from "./errors.ts";
import { FileSpace } from "./files.ts";
import { present, Recent } from "./util.ts";

export type DatasetRow = {
  id: number;
  slug: string;
  bucket: string;
  prefix: string;
  title: string | null;
  description: string | null;
  license: string | null;
  tags: string;
  readme: string | null;
  public: number;
  created_at: string;
  updated_at: string;
  stats: string | null;
  problem: string | null;
  counted_at: string | null;
};

const README_BYTES = 50_000;

export class Datasets {
  private readonly readmes = new Recent<{ text?: string }>(60_000, 200);

  constructor(
    private readonly db: SqlDatabase,
    private readonly buckets: Buckets,
    readonly counter: Counter,
  ) {}

  find(slug: string): Promise<DatasetRow | null> {
    return this.db.prepare("SELECT * FROM datasets WHERE slug = ?").bind(slug).first<DatasetRow>();
  }

  async all(): Promise<DatasetRow[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM datasets ORDER BY slug")
      .all<DatasetRow>();
    return results;
  }

  /** What the caller may read, narrowed to those that have every word of `query` somewhere. */
  async list(caller: Caller, query = ""): Promise<Dataset[]> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = (await this.all()).filter((row) => {
      if (!canRead(caller, row)) return false;
      const text = [row.slug, row.title, row.description, ...JSON.parse(row.tags)]
        .join("\n")
        .toLowerCase();
      return words.every((word) => text.includes(word));
    });
    for (const row of rows) this.counter.freshen(row);
    const access = await this.bucketAccess();
    return rows.map((row) => toDataset(row, caller, access));
  }

  async show(row: DatasetRow, caller: Caller): Promise<Dataset> {
    return toDataset(row, caller, await this.bucketAccess());
  }

  async detail(row: DatasetRow, caller: Caller): Promise<DatasetDetail> {
    this.counter.freshen(row);
    const found = row.readme === null ? await this.bucketReadme(row) : undefined;
    return {
      ...(await this.show(row, caller)),
      ...(row.readme !== null
        ? { readme: row.readme, readmeFrom: "igloo" as const }
        : found !== undefined && { readme: found, readmeFrom: "bucket" as const }),
    };
  }

  async space(row: DatasetRow) {
    const { store, delivery } = await this.buckets.open(row.bucket);
    return { space: FileSpace.of(store, row.prefix), delivery };
  }

  async create(input: z.output<typeof createDataset>): Promise<DatasetRow> {
    const { slug, bucket, prefix } = input;
    if (!(await this.buckets.get(bucket))) {
      throw invalid(`bucket: There is no bucket called ${bucket} here.`);
    }
    if (!isFolder(prefix)) {
      if (!isKey(prefix)) throw invalid("prefix: This isn't a folder or a file in a bucket.");
      const { store } = await this.buckets.open(bucket);
      await store.head(prefix).catch((error: { status?: number }) => {
        if (error.status !== 404) throw error;
        throw invalid(`prefix: There is no file ${prefix}.`, 'A folder ends in "/".');
      });
    }
    const now = new Date().toISOString();
    const values = {
      slug,
      bucket,
      prefix,
      title: input.title || null,
      description: input.description || null,
      license: input.license || null,
      tags: JSON.stringify([...new Set(input.tags ?? [])]),
      readme: input.readme || null,
      public: input.public,
      created_at: now,
      updated_at: now,
    };
    const columns = Object.keys(values);
    const { meta } = await this.db
      .prepare(
        `INSERT INTO datasets (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
         ON CONFLICT (slug) DO NOTHING`,
      )
      .bind(...Object.values(values))
      .run();
    if (meta.changes === 0) throw slugTaken(slug);
    const row = (await this.find(slug))!;
    void this.counter.count(row);
    return row;
  }

  async update(row: DatasetRow, change: z.output<typeof updateDataset>): Promise<DatasetRow> {
    const values: Record<string, unknown> = {};
    for (const field of ["title", "description", "license", "readme"] as const) {
      if (change[field] !== undefined) values[field] = change[field] || null;
    }
    if (change.tags !== undefined) values.tags = JSON.stringify([...new Set(change.tags ?? [])]);
    if (change.public !== undefined) values.public = change.public;
    if (change.slug !== undefined && change.slug !== row.slug) {
      if (await this.find(change.slug)) throw slugTaken(change.slug);
      values.slug = change.slug;
    }
    if (Object.keys(values).length > 0) {
      values.updated_at = new Date().toISOString();
      const set = Object.keys(values).map((column) => `${column} = ?`);
      await this.db
        .prepare(`UPDATE datasets SET ${set.join(", ")} WHERE id = ?`)
        .bind(...Object.values(values), row.id)
        .run();
    }
    return (await this.find(change.slug ?? row.slug))!;
  }

  async forget(row: DatasetRow): Promise<void> {
    await this.db.prepare("DELETE FROM datasets WHERE id = ?").bind(row.id).run();
  }

  /** Count now, and answer when it is done or after a few seconds, whichever is first. */
  async refresh(row: DatasetRow): Promise<DatasetRow> {
    this.readmes.delete(String(row.id));
    await Promise.race([this.counter.count(row), Bun.sleep(5000)]);
    return (await this.find(row.slug)) ?? row;
  }

  /** The folder's README.md, however it is capitalised. None, if the bucket can't be read now. */
  private async bucketReadme(row: DatasetRow): Promise<string | undefined> {
    const known = this.readmes.get(String(row.id));
    if (known) return known.text;
    try {
      const { space } = await this.space(row);
      const file = await space.readme();
      const text = file && new TextDecoder().decode(await space.read(file, 0, README_BYTES));
      // A character cut in half at the limit isn't one.
      const value = { text: text?.replace(/\uFFFD$/, "") };
      this.readmes.set(String(row.id), value);
      return value.text;
    } catch {
      return undefined;
    }
  }

  private async bucketAccess(): Promise<Map<string, string>> {
    const { results } = await this.db
      .prepare("SELECT name, access FROM buckets")
      .all<{ name: string; access: string }>();
    return new Map(results.map((b) => [b.name, b.access]));
  }
}

const slugTaken = (slug: string) =>
  new ApiError(409, "NameTaken", `There already is a dataset called ${slug} here.`, {
    hint: "Choose another name.",
  });

function toDataset(row: DatasetRow, caller: Caller, access: Map<string, string>): Dataset {
  return present({
    slug: row.slug,
    title: row.title,
    description: row.description,
    license: row.license,
    tags: JSON.parse(row.tags) as string[],
    public: row.public === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stats: row.stats && (JSON.parse(row.stats) as Dataset["stats"]),
    ...(canWrite(caller, row) && {
      source: { bucket: row.bucket, prefix: row.prefix },
      writable: access.get(row.bucket) === "write",
      problem: row.problem && (JSON.parse(row.problem) as Problem),
    }),
  }) as Dataset;
}
