import { describe, expect, test } from "bun:test";
import fixtures from "../../../spec/fixtures/names.json";
import { formatName, isPinned, parseName, pinnedName, validateName } from "./names.ts";

describe("name fixtures", () => {
  test.each(fixtures.valid.map((name) => [name.input, name] as const))("%s", (input, name) => {
    const { input: _, ...expected } = name;
    expect(parseName(input)).toEqual(expected as never);
    // Written back the same, but for the default ref and the handle's case.
    const rest = input.slice(name.authority.length).replace(/@latest$/, "");
    expect(formatName(parseName(input)!)).toBe(name.authority + rest);
  });

  test.each(fixtures.invalid)("rejects %p", (input) => {
    expect(parseName(input)).toBeNull();
  });
});

test("a version has one spelling, and must be a safe integer", () => {
  expect(parseName("cldixon.com/usbr@03")).toBeNull();
  expect(parseName("cldixon.com/usbr@99999999999999999999")).toBeNull();
});

test("errors name the part", () => {
  const result = validateName("cldixon/usbr");
  expect(result).toEqual({ ok: false, errors: ["authority: expected a handle or a DID"] });
});

test("pinnedName", () => {
  const did = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
  const name = pinnedName(did, "usbr", "a".repeat(64));
  expect(name).toBe(`${did}/usbr@sha256:${"a".repeat(64)}`);
  expect(isPinned(parseName(name)!)).toBe(true);
  expect(isPinned(parseName(`cldixon.com/usbr@sha256:${"a".repeat(64)}`)!)).toBe(false);
  expect(isPinned(parseName(`${did}/usbr@3`)!)).toBe(false);
});
