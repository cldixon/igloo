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

test("every error code the server's code has is explained", async () => {
  const src = new URL("../../../src/", import.meta.url).pathname;
  const codes = new Set<string>();
  for await (const file of new Bun.Glob("**/*.ts").scan(src)) {
    if (file.endsWith(".test.ts")) continue;
    const text = await Bun.file(src + file).text();
    for (const [, code] of text.matchAll(/new ApiError\(\s*\d+,\s*"([A-Za-z]+)"/g))
      codes.add(code!);
    for (const [, code] of text.matchAll(/error: "([A-Z][A-Za-z]+)"/g)) codes.add(code!);
  }
  codes.delete("InvalidToken"); // Only for tools: pages have a session, not a token.
  expect(codes.size).toBeGreaterThan(40);
  expect([...codes].filter((code) => !KNOWN_CODES.includes(code))).toEqual([]);
});

test("every error code of the format's tool API is explained", async () => {
  const spec = await Bun.file(new URL("../../../../docs/spec/format.md", import.meta.url)).text();
  const list = /Error codes beyond those in section 5: ([^]*?)\n- /.exec(spec)![1]!;
  const codes = [...list.matchAll(/`([A-Z][A-Za-z]+)`/g)].map((m) => m[1]!);
  expect(codes.length).toBeGreaterThan(10);
  expect(codes.filter((code) => !KNOWN_CODES.includes(code))).toEqual([]);
});

test("too many requests says how long to wait", () => {
  const limited = (after?: number) =>
    explain(new ApiError(429, { error: "RateLimited", message: "Too many requests." }, after));
  expect(limited(7)).toContain("Wait 7 seconds, then try again.");
  expect(limited(600)).toContain("Wait 10 minutes");
  expect(limited()).toContain("Wait 60 seconds");
  // Two limits share a code, and each has its own sentence.
  expect(
    explain(
      new ApiError(429, {
        error: "TooManyAttempts",
        message: "Too many sign-ins. Wait a few minutes.",
      }),
    ),
  ).toStartWith("Too many sign-ins. Wait a few minutes.");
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
