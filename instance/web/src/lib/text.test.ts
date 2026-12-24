import { expect, test } from "bun:test";
import { encodePath, folderIn, safeNext, toSlug, toTags, unused } from "./text.ts";

test("names made from folders are allowed ones", () => {
  expect(toSlug("Old Data")).toBe("old-data");
  expect(toSlug("Débits/2026/")).toBe("debits-2026");
  expect(toSlug("__x__")).toBe("x");
  expect(toSlug("admin")).toBe("admin-data");
  expect(toSlug("水")).toBe("");
  expect(unused("main", ["main", "main-2"])).toBe("main-3");
});

test("tags", () => {
  expect(toTags("Water, time series,#water,, ")).toEqual(["water", "time-series"]);
});

test("folders to addresses and back", () => {
  expect(encodePath("a b/50%#.csv")).toBe("a%20b/50%25%23.csv");
  expect(folderIn("/flows/a%20b/", "/flows")).toBe("a b/");
  expect(folderIn("/flows/", "/flows")).toBe("");
  expect(folderIn("/flows/%zz/", "/flows")).toBe("%zz/");
});

test("signing in only leads to pages of this site", () => {
  const origin = "https://data.example.com";
  expect(safeNext("/connect?code=WXYZ-2345", origin)).toBe("/connect?code=WXYZ-2345");
  for (const bad of [null, "", "https://evil.test", "//evil.test", "/\\evil.test", "/\t/evil.test"])
    expect(safeNext(bad, origin)).toBe("/admin");
});
