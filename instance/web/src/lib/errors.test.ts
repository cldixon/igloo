import { expect, test } from "bun:test";
import { ApiError, explain, KNOWN_CODES, SIGN_IN_ERRORS } from "./errors.ts";

const doc = await Bun.file(new URL("../../../docs/console-api.md", import.meta.url)).text();

test("every error code in the API's documentation is explained", () => {
  const codes = [...doc.matchAll(/\b[45]\d\d ([A-Z][A-Za-z]+)/g)].map((m) => m[1]!);
  expect(codes.length).toBeGreaterThan(30);
  expect(codes.filter((code) => !KNOWN_CODES.includes(code))).toEqual([]);
  const reasons = [...doc.matchAll(/^\| `([a-z_]+)` +\|/gm)].map((m) => m[1]!);
  expect(reasons.filter((r) => r !== "error" && !(r in SIGN_IN_ERRORS))).toEqual([]);
});

const say = (error: string, message: string) => explain(new ApiError(400, { error, message }));

test("an explanation is sentences, not codes", () => {
  for (const code of KNOWN_CODES) {
    const text = say(code, "Something specific");
    expect(text).toMatch(/^[A-Z].*\.$/s);
    expect(text).not.toContain(code);
  }
  expect(say("InvalidRequest", "title: expected at most 200 characters")).toBe(
    "The title can't be saved like this: expected at most 200 characters.",
  );
  expect(say("FileTooLarge", "Files here can be at most 5368709120 bytes")).toBe(
    "Files here can be at most 5.0GB.",
  );
  // A code from a newer server.
  expect(say("BrandNew", "Do this instead")).toBe("Do this instead.");
  expect(explain(new TypeError("Failed to fetch"))).toContain("Couldn't reach the server");
});
