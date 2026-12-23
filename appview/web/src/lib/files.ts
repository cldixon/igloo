/**
 * Reading a dataset's files from where its owner keeps them. This runs in the
 * reader's browser: nothing here passes through the site. The manifest is
 * checked against the hash in the record before anything in it is used.
 */
import {
  manifestRef,
  parseManifest,
  type Location,
  type Manifest,
  type ManifestFile,
} from "@igloo/lexicon";
import type { z } from "zod";

export type VersionTarget = {
  did: string;
  slug: string;
  version: number;
  manifest: z.infer<typeof manifestRef>;
  locations: Location[];
};
export type LoadedManifest = { manifest: Manifest; location: Location };
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Larger manifests name tens of thousands of files; the igloo client is the tool for those. */
export const MAX_BROWSER_MANIFEST = 8 * 1024 * 1024;

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const encodeDid = (did: string) => encodeURIComponent(did).replace(/%3A/g, ":");

export function isLoopbackUrl(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === "localhost" || hostname === "127.0.0.1";
}

/**
 * A stranger's record must not make a browser call services on its own
 * machine, so loopback locations only count when this page is itself local.
 */
export function usableLocations(locations: Location[], pageUrl: string): Location[] {
  return isLoopbackUrl(pageUrl) ? locations : locations.filter((l) => !isLoopbackUrl(l.url));
}

const root = (url: string) => url.replace(/\/+$/, "");

export function manifestUrl(location: Location, target: VersionTarget): string {
  const { sha256 } = target.manifest;
  return location.type === "https"
    ? `${root(location.url)}/igloo/v1/manifests/${sha256}.json`
    : `${root(location.url)}/igloo/v1/manifests/${encodeDid(target.did)}/${target.slug}/sha256:${sha256}`;
}

export function fileUrl(
  location: Location,
  target: VersionTarget,
  file: Pick<ManifestFile, "path" | "key">,
): string {
  return location.type === "https"
    ? `${root(location.url)}/${encodePath(file.key)}`
    : `${root(location.url)}/igloo/v1/files/${encodeDid(target.did)}/${target.slug}/sha256:${target.manifest.sha256}/${encodePath(file.path)}?stream=1`;
}

/** Try each location in order until one has the right manifest. */
export async function loadManifest(
  target: VersionTarget,
  locations: Location[],
  doFetch: FetchLike = (url, init) => fetch(url, init),
): Promise<LoadedManifest> {
  if (target.manifest.size > MAX_BROWSER_MANIFEST) {
    throw new Error("This version has too many files to list here. Use igloo to load it.");
  }
  const failures: string[] = [];
  for (const location of locations) {
    try {
      const response = await doFetch(manifestUrl(location, target), {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await readExactly(response, target.manifest.size);
      if ((await sha256(bytes)) !== target.manifest.sha256) {
        throw new Error("the file list doesn't match its hash");
      }
      const parsed = parseManifest(bytes);
      if (!parsed.ok) throw new Error("the file list isn't valid");
      const { owner, dataset, version } = parsed.value;
      if (owner !== target.did || dataset !== target.slug || version !== target.version) {
        throw new Error("the file list is for another dataset");
      }
      return { manifest: parsed.value, location };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      failures.push(`${new URL(location.url).host}: ${why}`);
    }
  }
  throw new Error(failures.join("; ") || "The record names no location this page can read.");
}

async function readExactly(response: Response, size: number): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(size);
  let at = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no answer");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > size) {
      await reader.cancel().catch(() => {});
      throw new Error("the file list is larger than its record says");
    }
    bytes.set(value, at);
    at += value.length;
  }
  if (at !== size) throw new Error("the file list is shorter than its record says");
  return bytes;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
