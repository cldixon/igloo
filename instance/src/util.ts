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

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs work with the same key one at a time, in order. */
export class Mutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.tails.get(key) ?? Promise.resolve();
    const mine = before.then(work, work);
    const tail = mine.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return mine;
  }
}

/** A request's body, or null when it is larger than `limit`. Stops reading at the limit. */
export async function readBody(req: Request, limit: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length") ?? 0) > limit) return null;
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const MAX_JSON_BYTES = 8 * 1024 * 1024;

/** Read and check a JSON body, for routes that may say what is wrong with it. */
export async function readJson<T extends z.ZodType>(req: Request, schema: T): Promise<z.output<T>> {
  const bytes = await readBody(req, MAX_JSON_BYTES);
  if (!bytes) throw new ApiError(413, "TooLarge", "The request is larger than 8 MiB");
  let json: unknown;
  try {
    json = bytes.length === 0 ? {} : JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalid("The request is not JSON");
  }
  return check(schema, json);
}

export function check<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issues = result.error.issues
    .slice(0, 5)
    .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message));
  throw invalid(issues.join("; "));
}

/** An error and its causes on one line, for the log. OAuth failures wrap the real reason. */
export function describe(error: unknown): string {
  const lines: string[] = [];
  for (let e = error, depth = 0; e && depth < 6; depth++) {
    lines.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    e = e instanceof Error ? e.cause : undefined;
  }
  // Other servers write some of these: keep each error to one line, and short.
  return lines
    .join(" <- ")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .slice(0, 1000);
}

/** The part of a list of keys or paths that fits in an error message. */
export function some(list: string[], max = 5): string {
  const more = list.length - max;
  return list.slice(0, max).join(", ") + (more > 0 ? ` and ${more} more` : "");
}
