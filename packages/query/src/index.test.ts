import { expect, test } from "bun:test";
import { cell, fromArrow, identifier, moment, queryable, reader, tables } from "./index.ts";

test("each readable file is a table, with a short name unless two would collide", () => {
  const found = tables(
    [
      { path: "2026/flows.parquet", format: "parquet" },
      { path: "train/x.csv", format: "csv" },
      { path: "test/X.csv.gz", format: "csv" },
      { path: "notes.txt" },
      { path: "a.arrow", format: "arrow" },
    ],
    (path) => `https://i.test/d/${path}`,
  );
  expect(found.map((t) => t.name)).toEqual(["flows", "train/x.csv", "test/X.csv.gz"]);
  expect(found[0]).toEqual({
    name: "flows",
    path: "2026/flows.parquet",
    url: "https://i.test/d/2026/flows.parquet",
    format: "parquet",
  });
});

test("addresses and names can't break out of the SQL", () => {
  expect(reader("https://i.test/it's.csv", "csv")).toBe("read_csv('https://i.test/it''s.csv')");
  expect(identifier("flows")).toBe('"flows"');
  expect(identifier('a"b.csv')).toBe('"a""b.csv"');
  expect(() => reader("https://i.test/a", "toString")).toThrow();
});

test("formats", () => {
  expect(queryable("jsonl")).toBe(true);
  expect(queryable("arrow")).toBe(false);
  expect(queryable(undefined)).toBe(false);
  expect(queryable("constructor")).toBe(false);
});

test("cells are text", () => {
  expect(cell(null)).toBe("NULL");
  expect(cell(12n)).toBe("12");
  expect(cell({ n: 1n })).toBe('{"n":"1"}');
  expect(cell(new Date(0))).toBe("1970-01-01 00:00:00");
});

test("days and times read as people write them", () => {
  const noon = Date.UTC(2026, 4, 1, 12);
  expect(fromArrow({ typeId: 10 }, noon)).toBe("2026-05-01 12:00:00");
  expect(fromArrow({ typeId: 10 }, noon + 250)).toBe("2026-05-01 12:00:00.25");
  expect(fromArrow({ typeId: 10, timezone: "UTC" }, noon)).toBe("2026-05-01 12:00:00 UTC");
  expect(fromArrow({ typeId: 8 }, noon)).toBe("2026-05-01");
  expect(fromArrow({ typeId: 10 }, null)).toBeNull();
  expect(fromArrow({ typeId: 10 }, 1e300)).toBe("1e+300");
  expect(fromArrow({ typeId: 2 }, noon)).toBe(noon);
  expect(moment("2026-05-01T06:10:20Z")).toBe("2026-05-01 06:10:20");
  expect(moment("last Tuesday")).toBe("last Tuesday");
});
