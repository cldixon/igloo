/**
 * Sending files from the browser straight to the bucket, through links the
 * server signs. A queue belongs to a dataset, not to a page, so uploads go on
 * while the owner looks at other pages of the console.
 */
import { relativePath } from "@igloo/lexicon";
import type { DraftFile, UploadInstruction } from "@igloo/shared";
import { sha256Hex, type PickedFile } from "@igloo/ui";
import { SvelteMap } from "svelte/reactivity";
import { completeUpload, explain, removeFile, requestUploads } from "./api.ts";

/** Hashing first lets the server skip what the bucket has. Only for what fits in memory. */
const MAX_HASHED_BYTES = 64 * 1024 * 1024;
/** Links for one file work for an hour, so don't ask for more than are sent soon. */
const BATCH_FILES = 50;
const BATCH_BYTES = 1024 ** 3;
const FILES_AT_ONCE = 3;
const PARTS_AT_ONCE = 4;
const ATTEMPTS = 4;

export type UploadState = "waiting" | "hashing" | "sending" | "finishing" | "failed";

export class Upload {
  readonly path: string;
  readonly file: File;
  state = $state<UploadState>("waiting");
  sent = $state(0);
  error = $state<string | null>(null);
  /** The draft's file, once the server knows it. */
  id: string | null = null;
  abort = new AbortController();

  constructor({ path, file }: PickedFile) {
    this.path = path;
    this.file = file;
  }
}

class UploadQueue {
  items = $state<Upload[]>([]);
  /** Goes up whenever the server's list of files changed. */
  changes = $state(0);
  #running = false;

  constructor(readonly slug: string) {}

  get active() {
    return this.items.some((i) => i.state !== "failed");
  }
  get bytes() {
    return this.items.reduce((sum, i) => sum + i.file.size, 0);
  }
  get sent() {
    return this.items.reduce((sum, i) => sum + i.sent, 0);
  }

  add(files: PickedFile[]) {
    for (const picked of files) {
      const again = this.items.find((i) => i.path === picked.path);
      if (again) this.#drop(again);
      const item = new Upload(picked);
      const allowed = relativePath.safeParse(picked.path);
      if (!allowed.success) {
        item.state = "failed";
        item.error = "This name has characters igloo can't use in a path. Rename the file first.";
      }
      this.items.push(item);
    }
    void this.#run();
  }

  retry(item: Upload) {
    item.abort = new AbortController();
    item.error = null;
    item.sent = 0;
    item.state = "waiting";
    void this.#run();
  }

  async cancel(item: Upload) {
    this.#drop(item);
    await this.#forget(item);
  }

  async cancelAll() {
    const items = [...this.items];
    for (const item of items) this.#drop(item);
    await Promise.all(items.map((item) => this.#forget(item)));
  }

  /** Stop, without telling the server: the draft itself is gone. */
  clear() {
    for (const item of [...this.items]) this.#drop(item);
  }

  #drop(item: Upload) {
    item.abort.abort();
    this.items = this.items.filter((i) => i.abort !== item.abort);
  }

  async #forget(item: Upload) {
    if (!item.id) return;
    await removeFile(this.slug, item.id).catch(() => {});
    this.changes++;
  }

  async #run() {
    if (this.#running) return;
    this.#running = true;
    try {
      for (;;) {
        const batch = this.#next();
        if (batch.length === 0) return;
        await this.#send(batch);
      }
    } finally {
      this.#running = false;
    }
  }

  #next(): Upload[] {
    const batch: Upload[] = [];
    let bytes = 0;
    for (const item of this.items) {
      if (item.state !== "waiting") continue;
      if (batch.length > 0 && bytes + item.file.size > BATCH_BYTES) break;
      batch.push(item);
      bytes += item.file.size;
      if (batch.length === BATCH_FILES) break;
    }
    return batch;
  }

  async #send(batch: Upload[]) {
    const hashes = new Map<Upload, string>();
    await eachLimit(batch, 2, async (item) => {
      item.state = "hashing";
      if (item.file.size > MAX_HASHED_BYTES) return;
      try {
        hashes.set(item, await sha256Hex(await item.file.arrayBuffer()));
      } catch {
        // The browser can't read it, as when it was moved after it was chosen.
        this.#fail(item, new Error("The file can't be read. It may have been moved or changed"));
      }
    });
    // Cancelled ones are gone from the list, and unreadable ones have failed.
    const ready = batch.filter((i) => !i.abort.signal.aborted && i.state === "hashing");
    if (ready.length === 0) return;
    let instructions: UploadInstruction[];
    try {
      const wanted = ready.map((item) => ({
        path: item.path,
        size: item.file.size,
        ...(hashes.has(item) && { sha256: hashes.get(item) }),
      }));
      instructions = (await requestUploads(this.slug, wanted)).uploads;
    } catch (error) {
      for (const item of ready) this.#fail(item, error);
      return;
    }
    this.changes++;
    const jobs = ready.map((item, i) => ({ item, to: instructions[i]! }));
    await eachLimit(jobs, FILES_AT_ONCE, async ({ item, to }) => {
      item.id = to.file.id;
      if (item.abort.signal.aborted) return this.#forget(item);
      try {
        if (!to.exists) {
          item.state = "sending";
          const parts = await sendBytes(item, to);
          item.state = "finishing";
          const { file } = await completeUpload(this.slug, to.file.id, parts);
          this.#done(item, file);
        } else this.#done(item, to.file);
      } catch (error) {
        if (!item.abort.signal.aborted) this.#fail(item, error);
      }
    });
  }

  #done(item: Upload, _file: DraftFile) {
    // From here on the server's list shows it, also when hashing it there failed.
    this.items = this.items.filter((i) => i.abort !== item.abort);
    this.changes++;
  }

  #fail(item: Upload, error: unknown) {
    item.state = "failed";
    item.error = explain(error);
    this.changes++;
  }
}

const queues = new SvelteMap<string, UploadQueue>();

/** The dataset's queue, the same one each time. */
export function uploadsOf(slug: string): UploadQueue {
  let queue = queues.get(slug);
  if (!queue) queues.set(slug, (queue = new UploadQueue(slug)));
  return queue;
}

/** Whether leaving the site would stop an upload. */
export const uploading = () => [...queues.values()].some((q) => q.active);

/** Stop everything, as when signing out. */
export function stopUploads() {
  for (const queue of queues.values()) queue.clear();
  queues.clear();
}

async function sendBytes(item: Upload, { url, headers = {}, upload }: UploadInstruction) {
  const { file, abort } = item;
  if (url) {
    // A Blob with a type makes the browser add a header the link doesn't cover.
    await put(url, file.slice(), headers, abort.signal, (sent) => (item.sent = sent));
    return undefined;
  }
  if (!upload) throw new Error("The server gave no address to send this file to");
  const { partSize, parts } = upload;
  const sent = new Array<number>(parts.length).fill(0);
  const done: { n: number; etag: string }[] = [];
  await eachLimit(parts, PARTS_AT_ONCE, async ({ n, url }, i) => {
    const slice = file.slice((n - 1) * partSize, Math.min(n * partSize, file.size));
    const etag = await put(url, slice, {}, abort.signal, (bytes) => {
      sent[i] = bytes;
      item.sent = sent.reduce((a, b) => a + b, 0);
    });
    if (!etag) {
      throw new Error(
        "The bucket's CORS rule has to expose ETag for large uploads. The self-test in Settings has the rule",
      );
    }
    done.push({ n, etag });
  });
  return done.sort((a, b) => a.n - b.n);
}

class Refused extends Error {}

/** PUT with progress, which fetch doesn't have. Tries again when that can help. */
async function put(
  url: string,
  body: Blob,
  headers: Record<string, string>,
  signal: AbortSignal,
  onprogress: (sent: number) => void,
): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await putOnce(url, body, headers, signal, onprogress);
    } catch (error) {
      if (signal.aborted || error instanceof Refused || attempt === ATTEMPTS) throw error;
      onprogress(0);
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      if (signal.aborted) throw error;
    }
  }
}

function putOnce(
  url: string,
  body: Blob,
  headers: Record<string, string>,
  signal: AbortSignal,
  onprogress: (sent: number) => void,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Refused("Cancelled"));
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort);
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => onprogress(e.loaded);
    xhr.onabort = () => reject(new Refused("Cancelled"));
    xhr.onerror = () =>
      reject(
        new Error(
          "Couldn't send this to the bucket from the browser. Either the connection dropped, or the bucket doesn't allow this page (CORS): the self-test in Settings can tell",
        ),
      );
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onprogress(body.size);
        resolve(xhr.getResponseHeader("etag"));
      } else if (xhr.status >= 500 || xhr.status === 429 || xhr.status === 408) {
        reject(new Error(`The bucket is having trouble (HTTP ${xhr.status}). Try again`));
      } else {
        reject(
          new Refused(
            `The bucket refused the file (HTTP ${xhr.status}). The link may have expired. Try again`,
          ),
        );
      }
    };
    xhr.send(body);
  });
}

/** Run `work` over a list, `limit` at a time. The first failure stops new ones from starting. */
async function eachLimit<T>(
  list: T[],
  limit: number,
  work: (item: T, index: number) => Promise<unknown>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < list.length && !failed) {
      const index = next++;
      try {
        await work(list[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
}
