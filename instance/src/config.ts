/**
 * Buckets declared in a file (docs/spec.md, section 5): the same few settings
 * for every provider, and keys named rather than written down, so the file can
 * live in a repository. Problems never repeat a value: it may be a secret.
 */
import { bucketName } from "@igloo/api";
import { providerOf, type CheckInput } from "@igloo/storage";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Env } from "./settings.ts";

/** The bucket that IGLOO_S3_* describes. */
export const DEFAULT_BUCKET = "default";

/** A connection that comes from outside, so the console can't change it. */
export type ManagedBucket = CheckInput & {
  name: string;
  /** Absent: the check works it out. */
  delivery?: "redirect" | "stream";
};

/** "/data/x" → "data/x/", the way folders are kept. */
export function folderOf(text: string | undefined): string {
  const folder = text?.trim().replace(/^\/+|\/+$/g, "");
  return folder ? `${folder}/` : "";
}

const text = z.string("must be text; put it in quotes").trim().min(1, "is empty");
const declared = z.strictObject({
  endpoint: text.max(2048).optional(),
  region: text.max(64).optional(),
  bucket: text.max(255),
  prefix: z.string().max(1024).optional(),
  accessKeyId: text.max(256),
  secretAccessKey: text.max(512),
  access: z.enum(["read", "write"]).default("read"),
  delivery: z.enum(["redirect", "stream"]).optional(),
  pathStyle: z.boolean().optional(),
});
const file = z.strictObject({ buckets: z.record(z.string(), z.unknown()).default({}) });

/** So that explain() can tell a setting that is missing from one that is wrong. */
const SEEN = { reportInput: true };

const REFERENCE = /\$\{([A-Za-z_]\w*)\}/g;

/** IGLOO_CONFIG is the path of a YAML or JSON file, or what would be in it. */
export function readConfig(value: string, env: Env, problems: string[]): ManagedBucket[] {
  const inline = /[\n{]/.test(value);
  const where = inline ? "IGLOO_CONFIG" : value;
  let source = value;
  if (!inline) {
    try {
      source = readFileSync(value, "utf8");
    } catch {
      problems.push(`IGLOO_CONFIG names ${value}, which can't be read`);
      return [];
    }
  }
  let content: unknown;
  try {
    content = Bun.YAML.parse(source);
  } catch {
    // The parser's own message may quote the line, and a secret with it.
    problems.push(`${where} isn't valid YAML or JSON`);
    return [];
  }
  const parsed = file.safeParse(content ?? {}, SEEN);
  if (!parsed.success) {
    problems.push(...explain(where, "", parsed.error));
    return [];
  }

  const buckets: ManagedBucket[] = [];
  for (const [name, raw] of Object.entries(parsed.data.buckets)) {
    const at = `buckets.${name}`;
    if (name === DEFAULT_BUCKET) {
      problems.push(`${where}: ${at} needs another name; ${name} is kept for IGLOO_S3_*`);
      continue;
    }
    if (!bucketName.safeParse(name).success) {
      problems.push(`${where}: ${at} must be lowercase letters, digits, - and _`);
      continue;
    }
    const before = problems.length;
    const filled = fill(raw, env, (key, missing) =>
      problems.push(`${where}: ${at}.${key} needs the variable ${missing}, which isn't set`),
    );
    if (problems.length > before) continue;
    const found = declared.safeParse(filled, SEEN);
    if (!found.success) {
      problems.push(...explain(where, at, found.error));
      continue;
    }
    const secret = (raw as Record<string, unknown>).secretAccessKey as string;
    if (!/^\s*\$\{\w+\}\s*$/.test(secret)) {
      problems.push(
        `${where}: ${at}.secretAccessKey must name a variable, such as \${MY_SECRET}, and not be the secret itself`,
      );
      continue;
    }
    const { prefix, pathStyle, delivery, ...rest } = found.data;
    if (!rest.endpoint && !rest.region) {
      problems.push(`${where}: ${at} needs an endpoint (or a region, for Amazon S3)`);
      continue;
    }
    buckets.push({
      name,
      provider: providerOf(rest.endpoint),
      ...rest,
      prefix: folderOf(prefix),
      ...(delivery && { delivery }),
      // false leaves it to the check, which tries both.
      ...(pathStyle && { pathStyle }),
    });
  }
  return buckets;
}

/** The settings of one bucket, with each ${NAME} replaced by that variable. */
function fill(raw: unknown, env: Env, missing: (key: string, name: string) => void): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      key,
      typeof value === "string"
        ? value.replace(REFERENCE, (_, name: string) => {
            const found = env[name]?.trim();
            if (!found) missing(key, name);
            return found ?? "";
          })
        : value,
    ]),
  );
}

function explain(where: string, at: string, error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = [at, ...issue.path].filter(Boolean).join(".");
    if (issue.code === "unrecognized_keys") {
      return `${where}: ${path && `${path} `}has settings Igloo doesn't know: ${issue.keys.join(", ")}`;
    }
    const missing = issue.code === "invalid_type" && issue.input === undefined;
    const what =
      issue.code === "invalid_value"
        ? `must be ${issue.values.join(" or ")}`
        : issue.code === "too_big"
          ? "is too long"
          : issue.code === "invalid_type" && issue.expected !== "string"
            ? `must be ${issue.expected === "boolean" ? "true or false" : "a list of settings by name"}`
            : issue.message;
    return `${where}: ${path || "it"} ${missing ? "is missing" : what}`;
  });
}
