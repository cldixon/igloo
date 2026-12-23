import { expect, test } from "bun:test";
import { duration, slugProblem } from "./text.ts";

test("a name that can't be used is explained, and one that can isn't", () => {
  for (const good of ["a", "river-levels", "2026.q1", "a_b"]) expect(slugProblem(good)).toBeNull();
  expect(slugProblem("Rivers")).toContain("lowercase");
  expect(slugProblem("a b")).toContain("dashes");
  expect(slugProblem("a/b")).toContain('"/"');
  expect(slugProblem("-a")).toContain("Start and end");
  expect(slugProblem("a".repeat(65))).toContain("64");
});

test("durations are in the largest unit that is exact", () => {
  expect([60, 90, 300, 600, 3600].map(duration)).toEqual([
    "1 minute",
    "90 seconds",
    "5 minutes",
    "10 minutes",
    "1 hour",
  ]);
});
