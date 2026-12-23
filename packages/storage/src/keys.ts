import { InvalidKeyError } from "./errors.ts";

const MAX_KEY_BYTES = 1024;

/**
 * The bucket key for `key`, which is relative to the connection's root.
 *
 * Keys follow the manifest's rules for paths: "/"-separated, no empty, "." or
 * ".." segments, no backslashes or control characters. S3 itself treats keys
 * as opaque, but URL parsers, proxies and disk-backed servers don't, so
 * anything that could be read as leaving the prefix is refused.
 */
export function bucketKey(prefix: string, key: string): string {
  if (typeof key !== "string" || key === "") throw new InvalidKeyError("it is empty");
  checkCharacters(key);
  if (key.startsWith("/")) throw new InvalidKeyError("it starts with a slash");
  for (const segment of key.split("/")) {
    if (segment === "") throw new InvalidKeyError("it has an empty segment");
    if (segment === "." || segment === "..") {
      throw new InvalidKeyError(`it has a "${segment}" segment`);
    }
  }
  const full = prefix ? `${prefix}/${key}` : key;
  if (new TextEncoder().encode(full).length > MAX_KEY_BYTES) {
    throw new InvalidKeyError(`it is longer than ${MAX_KEY_BYTES} bytes`);
  }
  return full;
}

/** Like bucketKey for the start of a key, which may be empty or end anywhere. */
export function bucketListPrefix(prefix: string, start: string): string {
  if (start.startsWith("/")) throw new InvalidKeyError("it starts with a slash");
  checkCharacters(start);
  if (start.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new InvalidKeyError("it has a dot segment");
  }
  return prefix ? `${prefix}/${start}` : start;
}

/** The connection's prefix without outer slashes; "" for the bucket's root. */
export function normalizePrefix(prefix: string | undefined): string {
  const trimmed = (prefix ?? "").replace(/^\/+|\/+$/g, "");
  if (trimmed) bucketKey("", trimmed);
  return trimmed;
}

/** The inverse of bucketKey; null for objects that no valid key names, such as folder markers. */
export function relativeKey(prefix: string, full: string): string | null {
  const root = prefix ? `${prefix}/` : "";
  if (!full.startsWith(root)) return null;
  const key = full.slice(root.length);
  try {
    bucketKey(prefix, key);
    return key;
  } catch {
    return null;
  }
}

function checkCharacters(key: string): void {
  if (/[\\\p{Cc}]/u.test(key)) {
    throw new InvalidKeyError("it has a backslash or control character");
  }
  if (/\p{Surrogate}/u.test(key)) throw new InvalidKeyError("it is not valid Unicode");
}
