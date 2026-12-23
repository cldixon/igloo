import { expect, test } from "bun:test";
import { isAmazon } from "./status.ts";
import { isNewer } from "./update-check.ts";

test("only Amazon's own storage is flagged for download fees", () => {
  expect(isAmazon(undefined)).toBe(true);
  expect(isAmazon("https://s3.eu-west-1.amazonaws.com")).toBe(true);
  expect(isAmazon("https://abc.r2.cloudflarestorage.com")).toBe(false);
  expect(isAmazon("https://amazonaws.com.example.org")).toBe(false);
});

test("newer releases", () => {
  expect(isNewer("0.10.0", "0.9.9")).toBe(true);
  expect(isNewer("0.2.0", "0.2.0")).toBe(false);
  expect(isNewer("0.1.9", "0.2.0")).toBe(false);
  expect(isNewer("1.0.0-beta.1", "0.2.0")).toBe(false);
});
