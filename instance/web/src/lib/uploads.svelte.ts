/**
 * Sending files from the browser straight to the bucket, through links the
 * server signs. A queue belongs to a dataset, not to a page, so uploads go on
 * while the owner looks at other pages of the console.
 */
import { filePath, type UploadTarget } from "@igloo/api";
import type { PickedFile } from "@igloo/ui";
import { completeUpload, refreshDataset, requestUploads } from "./api.ts";
import { ApiError, explain } from "./errors.ts";

/** Links for one file work for an hour, so don't ask for more than are sent soon. */
const BATCH_FILES = 50;
const BATCH_BYTES = 1024 ** 3;
const FILES_AT_ONCE = 3;
const PARTS_AT_ONCE = 4;
const ATTEMPTS = 4;

export class Upload {
  readonly path: string;
  readonly file: File;
  state = $state<"waiting" | "sending" | "finishing" | "done" | "failed">("waiting");
  sent = $state(0);
  error = $state<string | null>(null);
  /** A file is there already, and it may only be replaced when the owner says so. */
  exists = $state(false);
  overwrite = false;
  abort = new AbortController();

  constructor(path: string, file: File) {
    this.path = path;
    this.file = file;
  }
}

class UploadQueue {
  items = $state<Upload[]>([]);
  #running = false;

  constructor(readonly slug: string) {}

  get active() {
    return this.items.some((i) => i.state !== "failed" && i.state !== "done");
  }

  /** `folder` is "" or ends in "/". */
  add(files: PickedFile[], folder: string) {
    this.items = this.items.filter((i) => i.state !== "done");
    for (const { path, file } of files) {
      const item = new Upload(folder + path, file);
      const again = this.items.find((i) => i.path === item.path);
      if (again) this.cancel(again);
      if (!filePath.safeParse(item.path).success) {
        item.state = "failed";
        item.error = "This name has characters that can't be in a path. Rename the file first.";
      }
      this.items.push(item);
    }
    void this.#run();
  }

  retry(item: Upload) {
    item.overwrite = item.exists;
    item.exists = false;
    item.abort = new AbortController();
    item.error = null;
    item.sent = 0;
    item.state = "waiting";
    void this.#run();
  }

  cancel(item: Upload) {
    item.abort.abort();
    this.items = this.items.filter((i) => i.abort !== item.abort);
  }

  clear() {
    for (const item of [...this.items]) this.cancel(item);
  }

  async #run() {
    if (this.#running) return;
    this.#running = true;
    let sent = false;
    try {
      for (let batch = this.#next(); batch.length > 0; batch = this.#next()) {
        await this.#send(batch);
        sent ||= batch.some((item) => item.state === "done");
      }
    } finally {
      this.#running = false;
    }
    // Its files and size have changed. If this fails, the server counts again later by itself.
    if (sent) await refreshDataset(this.slug).catch(() => {});
  }

  /** The next files to ask links for: all to replace what is there, or none. */
  #next(): Upload[] {
    const batch: Upload[] = [];
    let bytes = 0;
    for (const item of this.items) {
      if (item.state !== "waiting") continue;
      if (batch.length > 0) {
        if (bytes + item.file.size > BATCH_BYTES || batch.length === BATCH_FILES) break;
        if (item.overwrite !== batch[0]!.overwrite) continue;
      }
      batch.push(item);
      bytes += item.file.size;
    }
    return batch;
  }

  async #send(batch: Upload[]) {
    let targets: UploadTarget[];
    try {
      const files = batch.map((item) => ({ path: item.path, size: item.file.size }));
      targets = (await requestUploads(this.slug, files, batch[0]!.overwrite)).uploads;
    } catch (error) {
      const exists = error instanceof ApiError && error.code === "FileExists";
      // One name that is taken refuses the whole batch, so find out which it is.
      if (exists && batch.length > 1) {
        await eachLimit(batch, FILES_AT_ONCE, (item) => this.#send([item]));
        return;
      }
      for (const item of batch) {
        item.exists = exists;
        fail(item, exists ? new Error("There is already a file with this name.") : error);
      }
      return;
    }
    const jobs = batch.map((item) => ({ item, to: targets.find((t) => t.path === item.path) }));
    await eachLimit(jobs, FILES_AT_ONCE, async ({ item, to }) => {
      if (item.abort.signal.aborted) return;
      try {
        if (!to) throw new Error("The server gave no address to send this file to.");
        item.state = "sending";
        const parts = await sendBytes(item, to);
        item.state = "finishing";
        if (parts) await completeUpload(this.slug, to, parts);
        item.state = "done";
      } catch (error) {
        if (!item.abort.signal.aborted) fail(item, error);
      }
    });
  }
}

function fail(item: Upload, error: unknown) {
  const { message, hint } = explain(error);
  item.state = "failed";
  item.error = [message, hint].filter(Boolean).join(" ");
}

const queues = new Map<string, UploadQueue>();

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

/** Sends the file, and answers with its parts when it went in more than one. */
async function sendBytes(item: Upload, { url, multipart }: UploadTarget) {
  const { file, abort } = item;
  if (url) {
    // A Blob with a type makes the browser add a header the link doesn't cover.
    await put(url, file.slice(), abort.signal, (sent) => (item.sent = sent));
    return undefined;
  }
  if (!multipart) throw new Error("The server gave no address to send this file to.");
  const { partSize, parts } = multipart;
  const sent = new Array<number>(parts.length).fill(0);
  const done: { n: number; etag: string }[] = [];
  await eachLimit(parts, PARTS_AT_ONCE, async ({ n, url }, i) => {
    const slice = file.slice((n - 1) * partSize, Math.min(n * partSize, file.size));
    const etag = await put(url, slice, abort.signal, (bytes) => {
      sent[i] = bytes;
      item.sent = sent.reduce((a, b) => a + b, 0);
    });
    if (!etag) {
      throw new Error(
        "The bucket's CORS rule has to expose ETag for large files. Check the bucket again under Buckets to see the rule to add.",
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
  signal: AbortSignal,
  onprogress: (sent: number) => void,
): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await putOnce(url, body, signal, onprogress);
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
  signal: AbortSignal,
  onprogress: (sent: number) => void,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Refused("Cancelled."));
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort);
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    xhr.open("PUT", url);
    xhr.upload.onprogress = (e) => onprogress(e.loaded);
    xhr.onabort = () => reject(new Refused("Cancelled."));
    xhr.onerror = () =>
      reject(
        new Error(
          "The file couldn't be sent to the bucket. Either the connection dropped, or the bucket doesn't allow this page. Check the bucket again under Buckets to find out.",
        ),
      );
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onprogress(body.size);
        resolve(xhr.getResponseHeader("etag"));
      } else if (xhr.status >= 500 || xhr.status === 429 || xhr.status === 408) {
        reject(new Error(`The bucket is having trouble (HTTP ${xhr.status}). Try again.`));
      } else {
        reject(new Refused(`The bucket refused the file (HTTP ${xhr.status}). Try again.`));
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
