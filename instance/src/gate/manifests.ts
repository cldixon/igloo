import {
  manifestKey,
  manifestSha256,
  MAX_MANIFEST_BYTES,
  parseManifest,
  type Manifest,
  type ManifestRef,
} from "@igloo/lexicon";
import type { ObjectReader } from "@igloo/storage";

export type VerifiedManifest = { bytes: Uint8Array<ArrayBuffer>; value: Manifest };

/** Enough for one of the largest, twice over. */
const DEFAULT_BYTES = 2 * MAX_MANIFEST_BYTES;

/**
 * Read a manifest from its place in the bucket and check its bytes against its
 * hash. Null when they don't match or it isn't a valid manifest.
 */
export async function readManifest(
  reader: ObjectReader,
  ref: ManifestRef,
): Promise<VerifiedManifest | null> {
  if (ref.size > MAX_MANIFEST_BYTES) return null;
  const object = await reader.get(manifestKey(ref.sha256));
  if (object.size !== ref.size) {
    await object.body.cancel();
    return null;
  }
  const bytes = new Uint8Array(await object.bytes());
  if ((await manifestSha256(bytes)) !== ref.sha256) return null;
  const parsed = parseManifest(bytes);
  return parsed.ok ? { bytes, value: parsed.value } : null;
}

/**
 * Verified manifests in memory, by hash: a hash always means the same bytes, so
 * an entry can't go stale. Whose manifest it is, is the caller's to check.
 */
export class ManifestCache {
  private readonly entries = new Map<string, VerifiedManifest>();
  private readonly loading = new Map<string, Promise<VerifiedManifest | null>>();
  private size = 0;
  private loadingBytes = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly maxBytes = DEFAULT_BYTES) {}

  async get(reader: ObjectReader, ref: ManifestRef): Promise<VerifiedManifest | null> {
    const known = this.entries.get(ref.sha256);
    if (known) {
      this.entries.delete(ref.sha256);
      this.entries.set(ref.sha256, known); // Most recently used goes last.
      return known;
    }
    // Shared only between requests to one owner's bucket: another bucket may not have it.
    const id = `${reader.connection.id} ${ref.sha256}`;
    let load = this.loading.get(id);
    if (!load) {
      load = this.inTurn(ref.size, () => readManifest(reader, ref)).finally(() =>
        this.loading.delete(id),
      );
      this.loading.set(id, load);
    }
    const manifest = await load;
    if (manifest && !this.entries.has(ref.sha256)) {
      this.entries.set(ref.sha256, manifest);
      this.size += manifest.bytes.length;
      for (const [hash, old] of this.entries) {
        if (this.size <= this.maxBytes || hash === ref.sha256) break;
        this.entries.delete(hash);
        this.size -= old.bytes.length;
      }
    }
    return manifest;
  }

  /**
   * Reading a manifest takes several times its size in memory for a moment. So
   * only as much is read at once as the cache may hold, and at least one.
   */
  private async inTurn<T>(bytes: number, work: () => Promise<T>): Promise<T> {
    while (this.loadingBytes > 0 && this.loadingBytes + bytes > this.maxBytes) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.loadingBytes += bytes;
    try {
      return await work();
    } finally {
      this.loadingBytes -= bytes;
      for (const wake of this.waiting.splice(0)) wake();
    }
  }
}
