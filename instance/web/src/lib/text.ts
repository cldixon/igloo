/** Words the console uses in more than one place. */
import { isSlug } from "@igloo/lexicon";
import type { SelfTestResult, Status } from "@igloo/shared";
import type { ChecklistItem } from "@igloo/ui";

/** What is wrong with a dataset's name, or null. */
export function slugProblem(slug: string): string | null {
  if (isSlug(slug)) return null;
  if (slug === "") return "Give it a name.";
  if (/[A-Z]/.test(slug)) return "Use lowercase letters only.";
  if (/\s/.test(slug)) return "Use dashes instead of spaces.";
  const odd = /[^a-z0-9._-]/u.exec(slug);
  if (odd) return `Names can't have "${odd[0]}": use a–z, 0–9, dots, dashes and underscores.`;
  if (slug.length > 64) return "Names are at most 64 characters.";
  return "Start and end with a letter or a number.";
}

/** The licences people choose for data, by SPDX id. Anything else can be typed. */
export const LICENSES: { id: string; meaning: string }[] = [
  { id: "CC0-1.0", meaning: "public domain: anyone may do anything with it" },
  { id: "CC-BY-4.0", meaning: "any use, with credit to you" },
  { id: "CC-BY-SA-4.0", meaning: "any use, with credit, and shared under the same licence" },
  { id: "CC-BY-NC-4.0", meaning: "non-commercial use, with credit" },
  { id: "ODC-By-1.0", meaning: "for databases: any use, with credit" },
  { id: "ODbL-1.0", meaning: "for databases: with credit, and derived databases stay open" },
  { id: "PDDL-1.0", meaning: "for databases: public domain" },
  { id: "CDLA-Permissive-2.0", meaning: "for data: any use, keeping the licence text" },
  { id: "MIT", meaning: "for code and small data: any use, keeping the notice" },
  { id: "Apache-2.0", meaning: "for code: any use, keeping the notices" },
];

/** "5 minutes", "90 seconds" */
export function duration(seconds: number): string {
  const one = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (seconds >= 3600 && seconds % 3600 === 0) return one(seconds / 3600, "hour");
  return seconds >= 60 && seconds % 60 === 0 ? one(seconds / 60, "minute") : one(seconds, "second");
}

/** Formats the query panel can read. */
export const QUERYABLE = ["parquet", "csv", "tsv", "json", "jsonl"];

export const nameOf = (account: { did: string; handle?: string }) => account.handle ?? account.did;

/** Whether the signed-in account can prepare and publish versions in this console. */
export const canPublish = (status: Status) => !!status.account?.uploads && !status.account.readOnly;

const CHECKS: Record<string, { label: string; help?: string }> = {
  put: {
    label: "Write a file to the bucket",
    help: "The key needs permission to put objects in this bucket.",
  },
  "write-refused": {
    label: "The key can't write",
    help: "IGLOO_S3_READ_ONLY is on, but this key can write. Use a key that can only read.",
  },
  head: {
    label: "See a file's size",
    help: "The key needs permission to read objects in this bucket.",
  },
  "ranged-get": {
    label: "Read part of a file",
    help: "Queries read only the parts they need, so the bucket has to support ranges.",
  },
  "signed-get": {
    label: "Links to files work",
    help: "Everyone who loads your data uses links like this one. Check the endpoint, the region and the server's clock.",
  },
  "signature-covers-key": {
    label: "A link opens only its own file",
    help: "Don't publish private data from this bucket: a link to one file would open others.",
  },
  "unsigned-get-refused": {
    label: "The bucket refuses anyone without a link",
    help: "Anyone who can guess an address can read this bucket. Turn off public access, or set IGLOO_S3_PUBLIC_URL if you want it public.",
  },
  delete: {
    label: "Delete a file",
    help: "The key needs permission to delete objects. Without it, uploads you cancel are left behind.",
  },
  "browser-uploads": {
    label: "Upload from this console",
    help: "Only uploading from the browser needs this (bucket settings, under CORS). The igloo command works without it.",
  },
  "gate-refuses-strangers": {
    label: "Refuse a stranger who asks for private data",
    help: "Don't publish private data until this passes.",
  },
  "public-address": {
    label: "This instance's address leads here",
    help: "Set IGLOO_PUBLIC_URL to the address people use, and check the domain points to this server.",
  },
};

const sentence = (s: string) => {
  const text = s[0]!.toUpperCase() + s.slice(1);
  return /[.!?]$/.test(text) ? text : `${text}.`;
};

/** The self-test's results in plain words, with what to do about a failure. */
export function explainChecks(checks: SelfTestResult["checks"]): ChecklistItem[] {
  return checks.map(({ name, status, detail }) => {
    const known = CHECKS[name];
    const parts = [detail && sentence(detail), status === "fail" && known?.help];
    return {
      id: name,
      label: known?.label ?? name,
      status,
      detail: parts.filter(Boolean).join(" ") || undefined,
    };
  });
}
