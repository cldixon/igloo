import { InvalidKeyError } from "./errors.ts";

const MAX_KEY_BYTES = 1024;

/**
 * The bucket key for `key`, which is relative to the connection's prefix.
 *
 * S3 treats keys as opaque, but URL parsers, proxies and disk-backed servers
 * don't, so anything that could be read as leaving the prefix is refused:
 * empty, "." and ".." segments, backslashes and control characters.
 */
export function bucketKey(prefix: string, key: string): string {
  const problem = keyProblem(key);
  if (problem) throw new InvalidKeyError(problem);
  const full = prefix + key;
  if (new TextEncoder().encode(full).length > MAX_KEY_BYTES) {
    throw new InvalidKeyError(`it is longer than ${MAX_KEY_BYTES} bytes`);
  }
  return full;
}

/** The bucket prefix for a folder relative to the connection's. "" or ends in "/". */
export function bucketFolder(prefix: string, folder: string): string {
  if (folder === "") return prefix;
  if (!folder.endsWith("/")) throw new InvalidKeyError('a folder ends in "/"');
  return `${bucketKey(prefix, folder.slice(0, -1))}/`;
}

export const isKey = (key: string): boolean => keyProblem(key) === null;
export const isFolder = (folder: string): boolean =>
  folder === "" || (folder.endsWith("/") && isKey(folder.slice(0, -1)));

/**
 * Whether an object is one of the owner's files. Folder markers and what macOS
 * and Igloo itself leave behind aren't, and a key no address can name can't be.
 */
export const isFile = (key: string): boolean =>
  isKey(key) && !/(?:^|\/)\.DS_Store$/.test(key) && !key.startsWith(CHECK_FOLDER);

/** Where the write test puts its one empty object. */
export const CHECK_FOLDER = ".igloo-check/";

function keyProblem(key: string): string | null {
  if (key === "") return "it is empty";
  if (/[\\\p{Cc}]/u.test(key)) return "it has a backslash or control character";
  if (/\p{Surrogate}/u.test(key)) return "it is not valid Unicode";
  if (key.startsWith("/")) return "it starts with a slash";
  for (const segment of key.split("/")) {
    if (segment === "") return "it has an empty segment";
    if (segment === "." || segment === "..") return `it has a "${segment}" segment`;
  }
  return null;
}
