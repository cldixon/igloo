import { expect, test } from "bun:test";
import { formatBytes, formatDate, plural, timeAgo } from "./format.js";

test("sizes read like an AutoIndex listing", () => {
  expect(formatBytes(512)).toBe("512B");
  expect(formatBytes(4198)).toBe("4.1K");
  expect(formatBytes(851443712)).toBe("812M");
  expect(formatBytes(2.1 * 2 ** 30)).toBe("2.1G");
});

test("dates and counts", () => {
  expect(formatDate("2026-10-02T14:11:03Z")).toBe("2026-10-02");
  expect(formatDate(undefined)).toBe("-");
  expect(plural(1, "file")).toBe("1 file");
  expect(plural(1200, "row")).toBe("1,200 rows");
});

test("timeAgo speaks in words, then gives the date", () => {
  const now = Date.parse("2026-10-11T12:00:00Z");
  expect(timeAgo("2026-10-11T11:59:50Z", now)).toBe("just now");
  expect(timeAgo("2026-10-11T11:00:00Z", now)).toBe("1 hour ago");
  expect(timeAgo("2026-10-06T12:00:00Z", now)).toBe("5 days ago");
  expect(timeAgo("2024-01-01T00:00:00Z", now)).toBe("2024-01-01");
});
