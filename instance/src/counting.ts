/** Counts datasets' files in the background, and the folders of a bucket that could be datasets. */
import { RESERVED_SLUGS, type Stats, type Suggestion, type Suggestions } from "@igloo/api";
import type { SqlDatabase } from "@igloo/platform";
import type { ObjectInfo, Store } from "@igloo/storage";
import type { Buckets } from "./buckets.ts";
import type { DatasetRow } from "./datasets.ts";
import { FileSpace } from "./files.ts";
import { formatOf } from "./preview/format.ts";
import { describe, mapLimit, Mutex } from "./util.ts";

const MAX_FILES = 100_000;
const FRESH_MS = 10 * 60_000;

/** Adds files up. */
class Tally {
  files = 0;
  bytes = 0;
  private last?: Date;
  private readonly byFormat = new Map<string, number>();

  add({ key, size, lastModified }: ObjectInfo): void {
    this.files++;
    this.bytes += size;
    if (lastModified && !(this.last && this.last >= lastModified)) this.last = lastModified;
    const format = formatOf(key);
    if (format) this.byFormat.set(format, (this.byFormat.get(format) ?? 0) + 1);
  }
  get formats(): string[] {
    return [...this.byFormat].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([f]) => f);
  }
  stats(partial: boolean): Stats {
    const { files, bytes, formats } = this;
    return {
      files,
      bytes,
      formats,
      partial,
      ...(this.last && { lastModified: this.last.toISOString() }),
      countedAt: new Date().toISOString(),
    };
  }
}

export async function countFiles(
  space: FileSpace,
  { max = MAX_FILES, stopped }: { max?: number; stopped?: () => boolean } = {},
): Promise<Stats> {
  const tally = new Tally();
  let cursor: string | undefined;
  do {
    const page = await space.page({ cursor });
    for (const object of page.objects) {
      if (tally.files >= max) return tally.stats(true);
      tally.add(object);
    }
    cursor = page.cursor;
  } while (cursor && !stopped?.());
  return tally.stats(cursor !== undefined);
}

/**
 * One count at a time per bucket. What was asked for is not written down: a
 * dataset without numbers is counted on the next start, and one with old
 * numbers when someone looks.
 */
export class Counter {
  private readonly queue = new Mutex();
  private readonly running = new Map<number, Promise<void>>();
  private stopping = false;

  constructor(
    private readonly db: SqlDatabase,
    private readonly buckets: () => Buckets,
  ) {}

  async resume(): Promise<void> {
    await this.countWhere("counted_at IS NULL");
  }

  /** After a bucket starts working again. */
  async retry(bucket: string): Promise<void> {
    await this.countWhere("bucket = ? AND (problem IS NOT NULL OR counted_at IS NULL)", bucket);
  }

  /** Count again if the numbers are old. The caller shows the old ones meanwhile. */
  freshen(row: DatasetRow): void {
    if (Date.now() - Date.parse(row.counted_at ?? "1970-01-01") > FRESH_MS) void this.count(row);
  }

  /** Never rejects: what goes wrong is kept as the dataset's problem. */
  count({ id, bucket }: Pick<DatasetRow, "id" | "bucket">): Promise<void> {
    const already = this.running.get(id);
    if (already) return already;
    const job = this.queue
      .run(bucket, () => this.countNow(id))
      .catch((error) => console.error(`Counting files failed: ${describe(error)}`))
      .finally(() => this.running.delete(id));
    this.running.set(id, job);
    return job;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all(this.running.values());
  }

  private async countWhere(where: string, ...values: string[]): Promise<void> {
    const { results } = await this.db
      .prepare(`SELECT id, bucket FROM datasets WHERE ${where}`)
      .bind(...values)
      .all<DatasetRow>();
    for (const row of results) void this.count(row);
  }

  private async countNow(id: number): Promise<void> {
    if (this.stopping) return;
    const row = await this.db
      .prepare("SELECT * FROM datasets WHERE id = ?")
      .bind(id)
      .first<DatasetRow>();
    if (!row) return;
    let stats: Stats | undefined;
    let problem: object | undefined;
    try {
      const { store } = await this.buckets().open(row.bucket);
      stats = await countFiles(FileSpace.of(store, row.prefix), { stopped: () => this.stopping });
    } catch (error) {
      problem =
        (error as { status?: number }).status === 404 && row.prefix && !row.prefix.endsWith("/")
          ? {
              code: "Other",
              message: `The file ${row.prefix} isn't in the bucket any more.`,
              hint: "Put it back, or forget the dataset.",
            }
          : await this.buckets().problem(row.bucket, error);
    }
    if (this.stopping) return;
    await this.db
      .prepare(
        "UPDATE datasets SET stats = coalesce(?, stats), problem = ?, counted_at = ? WHERE id = ?",
      )
      .bind(
        stats ? JSON.stringify(stats) : null,
        problem ? JSON.stringify(problem) : null,
        new Date().toISOString(),
        id,
      )
      .run();
  }
}

// --- Suggestions --------------------------------------------------------------

const SUGGEST = { ms: 10_000, folders: 500, filesPerFolder: 5_000, looseFiles: 10 };

/**
 * What in a bucket looks like a dataset: each top-level folder with a data file
 * anywhere in it. Data files lying loose at the top are suggested one by one, or
 * as the whole bucket when there are no such folders or too many of them.
 */
export async function suggest(
  store: Store,
  bucketName: string,
  datasets: { slug: string; prefix: string }[],
  taken: Iterable<string>,
  limits = SUGGEST,
): Promise<Suggestions> {
  const deadline = Date.now() + limits.ms;
  const late = () => Date.now() > deadline;
  const folders: string[] = [];
  const top = new Tally();
  const loose: ObjectInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ level: true, cursor });
    folders.push(...page.folders.filter((folder) => !folder.startsWith(".")));
    for (const object of page.objects) {
      top.add(object);
      if (formatOf(object.key) && loose.length <= limits.looseFiles) loose.push(object);
    }
    cursor = page.cursor;
  } while (cursor && folders.length < limits.folders && !late());
  let partial = cursor !== undefined || folders.length > limits.folders;

  const used = new Set(taken);
  const make = (prefix: string, name: string, counted: Omit<Stats, "countedAt">): Suggestion => {
    const { files, bytes, formats } = counted;
    const dataset = datasets.find((d) => d.prefix === prefix)?.slug;
    return {
      prefix,
      slug: dataset ?? freeSlug(name, used),
      files,
      bytes,
      formats,
      partial: counted.partial,
      ...(dataset && { dataset }),
    };
  };

  const counts = await mapLimit(folders.slice(0, limits.folders), 4, async (folder) => {
    if (late()) return null;
    return countFiles(new FileSpace(store, folder), { max: limits.filesPerFolder, stopped: late });
  });
  if (late()) partial = true;
  const suggestions = counts.flatMap((counted, i) => {
    if (!counted) return [];
    if (counted.partial && counted.formats.length === 0) partial = true;
    return counted.formats.length ? [make(folders[i]!, folders[i]!.slice(0, -1), counted)] : [];
  });

  const whole = loose.length > limits.looseFiles || (loose.length > 1 && suggestions.length === 0);
  if (whole) {
    const all = [top.stats(false), ...counts.filter((c) => c !== null)];
    suggestions.unshift(
      make("", bucketName, {
        files: all.reduce((sum, c) => sum + c.files, 0),
        bytes: all.reduce((sum, c) => sum + c.bytes, 0),
        formats: [...new Set(all.flatMap((c) => c.formats))],
        partial: partial || all.some((c) => c.partial),
      }),
    );
  } else {
    for (const file of loose) {
      const tally = new Tally();
      tally.add(file);
      suggestions.push(make(file.key, file.key.replace(/(?:\.\w{1,8})+$/, ""), tally.stats(false)));
    }
  }
  return { suggestions, partial };
}

/** A slug made from a name, that nothing else has. */
function freeSlug(name: string, used: Set<string>): string {
  const base =
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "-")
      .slice(0, 58)
      .replace(/^[-_]+|[-_]+$/g, "") || "data";
  const start = RESERVED_SLUGS.has(base) ? `${base}-data` : base;
  let slug = start;
  for (let n = 2; used.has(slug); n++) slug = `${start}-${n}`;
  used.add(slug);
  return slug;
}
