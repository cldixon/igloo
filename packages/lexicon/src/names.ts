/** Dataset names: `<authority>/<dataset>[@<ref>]`. */
import type { ValidationResult } from "./scalars.ts";
import { isDid, isSlug } from "./uri.ts";

/** Which version a name points at. */
export type Ref =
  { kind: "latest" } | { kind: "version"; version: number } | { kind: "manifest"; sha256: string };

export type DatasetName = {
  /** A handle, always lowercase once parsed, or a DID. */
  authority: string;
  dataset: string;
  ref: Ref;
};

const HANDLE_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isHandle(value: string): boolean {
  return value.length <= 253 && HANDLE_PATTERN.test(value);
}

/** A DID as it is, or a handle in lowercase (handles are case-insensitive). Null for neither. */
export function parseAuthority(value: string): string | null {
  if (isDid(value)) return value;
  return isHandle(value) ? value.toLowerCase() : null;
}

/** Parse `latest`, a version number or `sha256:<hex>`. Returns null for anything else. */
export function parseRef(value: string): Ref | null {
  if (value === "latest") return { kind: "latest" };
  if (/^[1-9][0-9]*$/.test(value)) {
    const version = Number(value);
    return Number.isSafeInteger(version) ? { kind: "version", version } : null;
  }
  const hash = /^sha256:([0-9a-f]{64})$/.exec(value);
  return hash ? { kind: "manifest", sha256: hash[1]! } : null;
}

export function formatRef(ref: Ref): string {
  switch (ref.kind) {
    case "latest":
      return "latest";
    case "version":
      return String(ref.version);
    case "manifest":
      return `sha256:${ref.sha256}`;
  }
}

/** Like parseName, saying what is wrong with a name that doesn't parse. */
export function validateName(input: string): ValidationResult<DatasetName> {
  const fail = (error: string) => ({ ok: false as const, errors: [error] });
  const slash = input.indexOf("/");
  if (slash === -1) return fail("name: expected <handle or DID>/<dataset>");
  const authority = parseAuthority(input.slice(0, slash));
  const rest = input.slice(slash + 1);
  const at = rest.indexOf("@");
  const dataset = at === -1 ? rest : rest.slice(0, at);
  const ref = at === -1 ? { kind: "latest" as const } : parseRef(rest.slice(at + 1));
  if (authority === null) return fail("authority: expected a handle or a DID");
  if (!isSlug(dataset)) return fail("dataset: expected a dataset slug");
  if (!ref) return fail("ref: expected latest, a version number or sha256:<64 hex>");
  return { ok: true, value: { authority, dataset, ref } };
}

/** Parse a dataset name. Returns null for anything malformed. */
export function parseName(input: string): DatasetName | null {
  const result = validateName(input);
  return result.ok ? result.value : null;
}

/** Write a name. `latest` is the default, so it is left out. */
export function formatName({ authority, dataset, ref }: DatasetName): string {
  const base = `${authority}/${dataset}`;
  return ref.kind === "latest" ? base : `${base}@${formatRef(ref)}`;
}

/** A name that never changes meaning: a DID and a manifest hash. */
export function pinnedName(ownerDid: string, dataset: string, sha256: string): string {
  return formatName({ authority: ownerDid, dataset, ref: { kind: "manifest", sha256 } });
}

/** True for a name that never changes meaning. */
export function isPinned(name: DatasetName): boolean {
  return isDid(name.authority) && name.ref.kind === "manifest";
}
