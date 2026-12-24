/** The process that apart.ts starts: reads one Parquet file and ends. */
import type { FromChild, ToChild } from "./apart.ts";
import { shortened } from "./format.ts";
import { readParquet } from "./parquet.ts";

const waiting = new Map<number, (bytes: Uint8Array<ArrayBuffer>) => void>();
const send = (message: FromChild) => process.send!(message);

const read = (start: number, end: number) =>
  new Promise<Uint8Array<ArrayBuffer>>((resolve) => {
    waiting.set(waiting.size, resolve);
    send({ id: waiting.size - 1, start, end });
  });

process.on("disconnect", () => process.exit(1));
process.on("message", (message: ToChild) => {
  if ("bytes" in message) return waiting.get(message.id)!(message.bytes);
  readParquet(message.size, read, message.rows).then(
    // Cut here, so that long texts aren't sent.
    (table) => send({ table: { ...table, rows: table.rows.map((row) => row.map(shortened)) } }),
    () => process.exit(1),
  );
});
