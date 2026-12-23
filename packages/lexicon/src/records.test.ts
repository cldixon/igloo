import { describe, expect, test } from "bun:test";
import fixtures from "../../../spec/fixtures/records.json";
import { NSID } from "./nsid.ts";
import {
  validateDataset,
  validateInstance,
  validateLocation,
  validateNotifyRecordInput,
  validateVersion,
} from "./records.ts";

describe.each([
  ["dataset", validateDataset, fixtures.dataset],
  ["version", validateVersion, fixtures.version],
  ["instance", validateInstance, fixtures.instance],
] as const)("%s fixtures", (_, validate, { rkey, valid, invalid }) => {
  test.each(valid.map((record, i) => [i, record] as const))("valid %d", (_, record) => {
    const { futureField, ...known } = record as Record<string, unknown>;
    if (Array.isArray(known.locations)) {
      known.locations = known.locations.filter(({ type }) => ["https", "gate"].includes(type));
    }
    expect(validate(record, rkey)).toEqual({ ok: true, value: known } as never);
    expect(validate(record, "other").ok).toBe(false);
  });

  test.each(invalid.map(({ why, record }) => [why, record] as const))("%s", (_, record) => {
    expect(validate(record).ok).toBe(false);
  });
});

test("dataset text limits", () => {
  const record = fixtures.dataset.valid[0]!;
  const ok = (change: object) => validateDataset({ ...record, ...change }).ok;
  expect(ok({ description: "x".repeat(3000) })).toBe(true);
  expect(ok({ description: "x".repeat(3001) })).toBe(false);
  // The README's limit is in bytes: é is two.
  expect(ok({ readme: "é".repeat(25_000) })).toBe(true);
  expect(ok({ readme: "é".repeat(25_001) })).toBe(false);
  expect(ok({ license: "x".repeat(101) })).toBe(false);
});

test("errors name the field", () => {
  const result = validateDataset({ ...fixtures.dataset.valid[0], name: "Usbr" });
  expect(result).toEqual({ ok: false, errors: ["name: expected a dataset slug"] });
});

test.each([
  "https://user:pw@example.com",
  "https://:pw@example.com",
  "https://example.com/a?b",
  "https://example.com?",
  "https://example.com/#x",
  "https:example.com",
  "https://exa\nmple.com",
  " https://example.com",
  "http://localhost.example.com",
  "javascript:alert(1)",
  "",
])("location URL %p is refused", (url) => {
  expect(validateLocation({ type: "https", url }).ok).toBe(false);
  expect(validateLocation({ type: "gate", url }).ok).toBe(false);
});

describe("notifyRecord input", () => {
  const did = "did:plc:abcdefghijklmnopqrstuvwx";

  test("accepts igloo records", () => {
    for (const path of [
      `${NSID.dataset}/usbr`,
      `${NSID.version}/usbr:3`,
      `${NSID.instance}/data.example.com`,
    ]) {
      expect(validateNotifyRecordInput({ uri: `at://${did}/${path}` }).ok).toBe(true);
    }
  });

  test("rejects other collections, handles, Spaces and malformed URIs", () => {
    for (const uri of [
      `at://${did}/app.bsky.feed.post/3k`,
      `at://alice.bsky.social/${NSID.dataset}/usbr`,
      `at://${did}/${NSID.dataset}`,
      `at:space/${did}/${NSID.dataset}/usbr`,
      "https://example.com",
    ]) {
      expect(validateNotifyRecordInput({ uri }).ok).toBe(false);
    }
  });
});
