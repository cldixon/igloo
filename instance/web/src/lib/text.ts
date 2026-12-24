import { RESERVED_SLUGS } from "@igloo/api";

/** A name for a dataset or bucket made from whatever the owner called it. */
export function toSlug(text: string): string {
  const slug = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 64)
    .replace(/^[-_]+|[-_]+$/g, "");
  return RESERVED_SLUGS.has(slug) ? `${slug}-data` : slug;
}

/** `name`, or name-2, name-3… when it is taken. */
export function unused(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(name)) return name;
  for (let n = 2; ; n++) {
    const next = `${name.slice(0, 60)}-${n}`;
    if (!used.has(next)) return next;
  }
}

/** Tags as someone types them: "Water, time series" → ["water", "time-series"]. */
export const toTags = (text: string): string[] => [
  ...new Set(
    text
      .split(/[,\n]/)
      .map((tag) =>
        tag
          .trim()
          .toLowerCase()
          .replace(/^#/, "")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, ""),
      )
      .filter(Boolean),
  ),
];

/** A path as an address has it: each segment encoded, the slashes kept. */
export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** The folder in an address after `base`: "/flows/a%20b/" → "a b/". "" is the top. */
export function folderIn(pathname: string, base: string): string {
  const rest = pathname.slice(base.length).replace(/^\/+|\/+$/g, "");
  if (!rest) return "";
  try {
    return `${rest.split("/").map(decodeURIComponent).join("/")}/`;
  } catch {
    return `${rest}/`;
  }
}

/** Where to go after signing in: a page of this site, or the console. */
export function safeNext(next: string | null, origin: string): string {
  if (!next?.startsWith("/")) return "/admin";
  try {
    const url = new URL(next, origin);
    return url.origin === origin ? url.pathname + url.search : "/admin";
  } catch {
    return "/admin";
  }
}

/** Formats the server shows the first rows of (docs/spec.md, Preview). */
export const previewable = (format: string | undefined) =>
  !!format && ["parquet", "csv", "tsv", "jsonl"].includes(format);
