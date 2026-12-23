/**
 * Measuring CSV and JSON files, which the server doesn't: DuckDB in this
 * browser reads each one, through a short link, and counts its rows and columns.
 */
import type { DraftFile } from "@igloo/shared";
import { DUCKDB_CDN, loadDuckDB, measureFile, type DuckDB } from "@igloo/query";
import { SvelteMap } from "svelte/reactivity";
import { editFile, fileLink } from "./api.ts";

const FORMATS = ["csv", "tsv", "json", "jsonl"];
/** Counting means downloading the whole file into memory, so ask before a big one. */
const MAX_AUTOMATIC_BYTES = 256 * 1024 * 1024;
const TIMEOUT_MS = 90_000;

export type Measuring = { state: "waiting" | "measuring" | "failed"; error?: string };

/** Files that are ready and could have columns, but don't say what they are. */
export const measurable = (f: DraftFile) =>
  f.status === "ready" &&
  !f.schema &&
  f.size > 0 &&
  FORMATS.includes(f.format ?? "") &&
  // Compressed in ways DuckDB can't read.
  !/\.(bz2|xz)$/i.test(f.path);

let database: Promise<DuckDB> | null = null;
function duckdb(): Promise<DuckDB> {
  database ??= withTimeout(loadDuckDB(DUCKDB_CDN));
  database.catch(() => (database = null));
  return database;
}

class Measurer {
  /** By the file's id. */
  files = new SvelteMap<string, Measuring>();
  changes = $state(0);
  #queue: DraftFile[] = [];
  #running = false;

  constructor(readonly slug: string) {}

  get busy() {
    return [...this.files.values()].filter((m) => m.state !== "failed").length;
  }

  /** Measure what hasn't been tried, except big files, which wait to be asked for. */
  offer(files: DraftFile[]) {
    for (const file of files) {
      if (measurable(file) && file.size <= MAX_AUTOMATIC_BYTES && !this.files.has(file.id)) {
        this.start(file);
      }
    }
  }

  start(file: DraftFile) {
    if (this.files.get(file.id)?.state === "measuring") return;
    this.files.set(file.id, { state: "waiting" });
    this.#queue.push(file);
    void this.#run();
  }

  async #measure(db: DuckDB, file: DraftFile) {
    const { url } = await fileLink(this.slug, file.id);
    const res = await fetch(url).catch(() => null);
    if (!res?.ok) throw new Error("the bucket didn't give this page the file (see the self-test)");
    // DuckDB sees from the name whether it is compressed.
    const name = `${file.id}-${file.path.split("/").pop()}`;
    await db.addFile!(name, new Uint8Array(await res.arrayBuffer()));
    try {
      return await withTimeout(measureFile(db, name, file.format!));
    } finally {
      await db.dropFile!(name).catch(() => {});
    }
  }

  async #run() {
    if (this.#running) return;
    this.#running = true;
    try {
      for (let file = this.#queue.shift(); file; file = this.#queue.shift()) {
        this.files.set(file.id, { state: "measuring" });
        try {
          const db = await duckdb();
          const profile = await this.#measure(db, file);
          await editFile(this.slug, file.id, { profile: { format: file.format, ...profile } });
          this.files.delete(file.id);
          this.changes++;
        } catch (error) {
          // DuckDB's first line says it; the rest quotes the SQL.
          const message = error instanceof Error ? error.message : String(error);
          this.files.set(file.id, {
            state: "failed",
            error: message.split("\n")[0]!.replaceAll(`${file.id}-`, "").slice(0, 300),
          });
        }
      }
    } finally {
      this.#running = false;
    }
  }
}

const measurers = new Map<string, Measurer>();
export function measurerOf(slug: string): Measurer {
  let measurer = measurers.get(slug);
  if (!measurer) measurers.set(slug, (measurer = new Measurer(slug)));
  return measurer;
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("DuckDB took too long. It loads from cdn.jsdelivr.net")),
      TIMEOUT_MS,
    );
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
