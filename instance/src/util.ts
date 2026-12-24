import type { z } from "zod";
import { ApiError, invalid } from "./errors.ts";

/** Run `work` over a list, at most `limit` at a time. Answers in the list's order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Runs work with the same key one at a time, in order. */
export class Mutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.tails.get(key) ?? Promise.resolve()).then(work);
    const tail = mine.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return mine;
  }
}

/** Remembers answers for a while, and forgets the oldest when there are too many. */
export class Recent<T> {
  private readonly entries = new Map<string, { until: number; value: T }>();
  constructor(
    private readonly ms: number,
    private readonly max = 5000,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    return entry && entry.until > Date.now() ? entry.value : undefined;
  }
  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { until: Date.now() + this.ms, value });
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }
  delete(key: string): void {
    this.entries.delete(key);
  }
}

const MAX_JSON_BYTES = 2 * 1024 * 1024;

/** Read a JSON body, and stop when it is too large. */
export async function readBody(req: Request): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (req.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_JSON_BYTES) {
      throw new ApiError(413, "TooLarge", "The request is larger than 2 MiB.");
    }
    chunks.push(chunk);
  }
  try {
    return size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw invalid("The request isn't JSON.");
  }
}

export const readJson = async <T extends z.ZodType>(req: Request, schema: T) =>
  check(schema, await readBody(req));

export function check<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issues = result.error.issues
    .slice(0, 5)
    .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message));
  throw invalid(issues.join("; "));
}

/** An error on one line, for the log. */
export const describe = (error: unknown): string =>
  (error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .slice(0, 500);

/** The part of a list of paths that fits in a message. */
export function some(list: string[], max = 5): string {
  const more = list.length - max;
  return list.slice(0, max).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** An object without its null and undefined fields: a missing value is absent, never null. */
export const present = <T extends object>(
  fields: T,
): { [K in keyof T]: Exclude<T[K], null | undefined> } =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null && value !== undefined),
  ) as never;

/** Lets a few run at a time; the rest wait their turn. */
export class Slots {
  private readonly waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((go) => this.waiting.push(go));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}
