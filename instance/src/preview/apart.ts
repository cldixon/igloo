/**
 * Reads a Parquet file in a process of its own. Parquet says how much it holds, and a few bytes
 * can say billions: unpacking that would take all of the server's memory or keep it busy for
 * minutes. Here only the small process ends. It knows no settings and gets its bytes from us.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApiError } from "../errors.ts";
import type { ParquetTable } from "./parquet.ts";

/** Everything one preview may download. */
const MAX_BYTES = 96 * 1024 * 1024;
/** At most half of what a small container has. */
const LIMITS = {
  memory: Math.min(768 * 1024 * 1024, process.constrainedMemory() / 2 || Infinity),
  ms: 30_000,
};
/** Beside this file: in the source, and as JavaScript in the npm package. */
const CHILD = fileURLToPath(
  new URL(`./parquet-child.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url),
);

export type ToChild =
  { size: number; rows: number } | { id: number; bytes: Uint8Array<ArrayBuffer> };
export type FromChild = { id: number; start: number; end: number } | { table: ParquetTable };

/** Null when the file can't be read as Parquet. */
export async function readParquetApart(
  size: number,
  read: (offset: number, length: number) => Promise<Uint8Array<ArrayBuffer>>,
  rows: number,
  limits = LIMITS,
): Promise<ParquetTable | null> {
  const { promise, resolve, reject } = Promise.withResolvers<ParquetTable | null>();
  let left = MAX_BYTES;
  const answer = async (message: FromChild) => {
    if ("table" in message) return resolve(message.table);
    const { id, start, end } = message;
    // Sizes are what the file says. One below zero would add to what may still be read.
    if (!(start >= 0 && end >= start)) return resolve(null);
    if ((left -= end - start) < 0) return reject(tooLarge());
    const bytes = await read(start, end - start);
    if (child.exitCode === null && !child.killed) child.send({ id, bytes } satisfies ToChild);
  };
  const child = Bun.spawn([process.execPath, CHILD], {
    // None of ours, which hold secrets. This one keeps Bun from writing a cache.
    env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdio: ["ignore", "ignore", "ignore"],
    serialization: "advanced",
    ipc: (message: FromChild) => void answer(message).catch(reject),
    onExit: () => resolve(null),
  });
  const watch = setInterval(() => {
    if (memoryOf(child.pid) > limits.memory) reject(tooLarge());
  }, 50);
  const timer = setTimeout(() => reject(tooLarge()), limits.ms);
  try {
    child.send({ size, rows } satisfies ToChild);
    return await promise;
  } finally {
    clearInterval(watch);
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

/** What a process holds, where Linux says so. Elsewhere only the time is limited. */
function memoryOf(pid: number): number {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
}

const tooLarge = () =>
  new ApiError(413, "TooLarge", "This file's rows are too large to preview.", {
    hint: "Query it, or download it.",
  });
