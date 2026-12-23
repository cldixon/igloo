import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import type { z } from "zod";
import * as api from "./api.ts";

/** One schema per file in spec/fixtures/api/. */
const schemas: Record<string, z.ZodType> = {
  "gate.info.response": api.gateInfo,
  "gate.links.request": api.linksRequest,
  "gate.links.all.request": api.linksRequest,
  "gate.links.response": api.linksResponse,
  "gate.links.truncated.response": api.linksResponse,
  "gate.error.response": api.gateError,
  "gate.dataset.response": api.gateDatasetResponse,
  "tools.whoami.response": api.whoamiResponse,
  "tools.uploads.request": api.uploadsRequest,
  "tools.uploads.response": api.uploadsResponse,
  "tools.uploads.complete.request": api.completeUploadRequest,
  "tools.uploads.complete.response": api.completeUploadResponse,
  "tools.publish.request": api.publishRequest,
  "tools.publish.response": api.publishResponse,
  "tools.publish.private.response": api.publishResponse,
  "tools.error.response": api.apiError,
  "tools.next-version.response": api.nextVersionResponse,
  "tools.datasets.response": api.toolDatasetsResponse,
  "tools.versions.response": api.versionsResponse,
  "tools.metadata.request": api.updateMetadataRequest,
  "tools.locations.request": api.updateLocationsRequest,
  "tools.dataset.response": api.toolDataset,
  "tools.members.response": api.membersResponse,
  "tools.members.update.request": api.updateMembersRequest,
  "tools.members.update.response": api.updateMembersResponse,
  "site.search.response": api.searchResponse,
  "site.dataset.response": api.datasetResponse,
  "site.owner.response": api.ownerResponse,
  "site.notify-record.request": api.notifyRecordInput,
};

const dir = new URL("../../../spec/fixtures/api/", import.meta.url);
const load = (name: string) => JSON.parse(readFileSync(new URL(`${name}.json`, dir), "utf8"));

describe("API fixtures", () => {
  test("every file has a schema", () => {
    const files = readdirSync(dir).map((f) => f.replace(/\.json$/, ""));
    expect(files.sort()).toEqual(Object.keys(schemas).sort());
  });

  // Equal, not just valid: a field missing from the schema would be dropped.
  test.each(Object.keys(schemas))("%s", (name) => {
    expect(schemas[name]!.parse(load(name))).toEqual(load(name));
  });
});

test("links request: a path list, or * for everything", () => {
  const request = load("gate.links.request");
  const ok = (change: object) => api.linksRequest.safeParse({ ...request, ...change }).success;
  expect(ok({ files: [] })).toBe(true);
  expect(ok({ files: "all" })).toBe(false);
  expect(ok({ files: undefined })).toBe(false);
  expect(ok({ files: ["../x"] })).toBe(false);
  expect(ok({ files: Array(10_001).fill("a") })).toBe(false);
  expect(ok({ owner: "cldixon.com" })).toBe(false);
});

test("locations are added whole and removed by URL", () => {
  const ok = (change: object) =>
    api.updateLocationsRequest.safeParse({ dataset: "usbr", ...change }).success;
  expect(ok({ remove: ["https://old.example.org"] })).toBe(true);
  expect(ok({ add: [{ type: "gate", url: "https://data.example.org" }] })).toBe(true);
  expect(ok({})).toBe(false);
  expect(ok({ add: [], remove: [] })).toBe(false);
  for (const url of [
    "http://pub.example.org",
    "javascript:alert(1)",
    "https://user:pass@pub.example.org",
    "https://pub.example.org/x?token=1",
  ]) {
    expect(ok({ add: [{ type: "https", url }] })).toBe(false);
  }
  expect(ok({ add: [{ type: "ftp", url: "https://pub.example.org" }] })).toBe(false);
  expect(ok({ add: [{ type: "gate", url: "https://data.example.org/path" }] })).toBe(false);
});

test("error codes: every one the spec names, and room for more", () => {
  // docs/spec/format.md, section 10.
  const named =
    "UploadsOff VisibilityFixed PublishedElsewhere PublicBucket MissingManifest InvalidManifest " +
    "MissingFiles WrongSize SignedOut NoSpaces SpacePolicyMismatch TermsNeeded LicenseNeeded " +
    "QuotaExceeded NoStorage";
  for (const code of `${named} ReadOnly VersionConflict`.split(" ")) {
    expect(api.API_ERROR_CODES as readonly string[]).toContain(code);
  }
  expect(api.apiError.safeParse({ error: "FromTheFuture", message: "?" }).success).toBe(true);
});

test("handles come out lowercase", () => {
  const did = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
  expect(api.member.parse({ did, handle: "Maya.Example.COM" }).handle).toBe("maya.example.com");
  const change = api.updateMembersRequest.parse({ dataset: "usbr", add: ["Lab.EDU", did] });
  expect(change.add).toEqual(["lab.edu", did]);
  expect(api.searchQuery.parse({ owner: "Lab.EDU" }).owner).toBe("lab.edu");
});

test("token datasets are slugs, or only *", () => {
  const ok = (datasets: unknown) => api.tokenDatasets.safeParse(datasets).success;
  expect(ok(["*"])).toBe(true);
  expect(ok(["usbr", "water"])).toBe(true);
  expect(ok(["usbr", "*"])).toBe(false);
});

test("uploads name the hash their key is made from", () => {
  const ok = (object: object) => api.uploadObject.safeParse({ size: 1, ...object }).success;
  expect(ok({ kind: "blob", blake3: "a".repeat(64) })).toBe(false);
  expect(ok({ kind: "outboard", sha256: "a".repeat(64) })).toBe(false);
});

test("an upload target has a link exactly when the object is missing", () => {
  const ok = (target: object) => api.uploadTarget.safeParse({ key: "k", ...target }).success;
  const url = "https://bucket.example.com/k";
  expect(ok({ exists: true, url })).toBe(false);
  expect(ok({ exists: false })).toBe(false);
  expect(ok({ exists: false, url })).toBe(true);
  expect(ok({ exists: false, url, headers: { a: "b" } })).toBe(true);
  expect(ok({ exists: true, headers: { a: "b" } })).toBe(false);
});

test("search query strings", () => {
  const parse = (query: string) =>
    api.searchQuery.safeParse(Object.fromEntries(new URLSearchParams(query)));
  expect(parse("q=water&column=&limit=20&owner=cldixon.com").data).toEqual({
    q: "water",
    limit: 20,
    owner: "cldixon.com",
  });
  expect(parse("").data).toEqual({});
  for (const bad of ["limit=0", "limit=101", "limit=x", "format=x-l", "owner=someone"]) {
    expect(parse(bad).success).toBe(false);
  }
});
