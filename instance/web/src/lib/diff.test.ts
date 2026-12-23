import { expect, test } from "bun:test";
import type { ManifestFile } from "@igloo/lexicon";
import type { DraftFile } from "@igloo/shared";
import { describeDiff, diffFiles } from "./diff.ts";

const old = (path: string, sha256: string) =>
  ({ path, sha256, key: path, size: 1 }) as ManifestFile;
const now = (path: string, sha256?: string) =>
  ({ id: path, path, sha256, size: 1, status: "ready" }) as DraftFile;

test("the next version is compared with the latest by path and hash", () => {
  const diff = diffFiles(
    [now("a", "1"), now("b", "9"), now("new")],
    [old("a", "1"), old("b", "2"), old("gone", "3")],
  );
  expect(Object.fromEntries(diff.changes)).toEqual({ a: "unchanged", b: "changed", new: "added" });
  expect(diff.removed.map((f) => f.path)).toEqual(["gone"]);
  expect(describeDiff(diff)).toBe("1 added, 1 changed, 1 removed, 1 unchanged");
});
