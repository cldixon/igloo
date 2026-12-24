import { expect, test } from "bun:test";
import { datasetSnippets, shareSnippets } from "./snippets.ts";

const origin = "https://data.example.com";
const file = { path: "2026/it's may.parquet", size: 1, format: "parquet" };
const code = (list: { id: string; code: string }[], id: string) =>
  list.find((s) => s.id === id)?.code;

test("a public dataset's snippets use its real address", () => {
  const list = datasetSnippets({ origin, slug: "flows", public: true, file });
  expect(list.map((s) => s.id)).toEqual(["duckdb", "python", "cli", "curl", "mcp"]);
  expect(code(list, "duckdb")).toContain(
    "read_parquet('https://data.example.com/flows/2026/it''s%20may.parquet')",
  );
  expect(code(list, "python")).toContain('igloo.load("data.example.com/flows")');
  expect(code(list, "cli")).toBe(
    "igloo info data.example.com/flows\nigloo get data.example.com/flows",
  );
  expect(code(list, "curl")).toBe(
    "curl -LO 'https://data.example.com/flows/2026/it%27s%20may.parquet'",
  );
  expect(code(list, "mcp")).toBe("https://data.example.com/mcp");
});

test("a private one needs a token, which only goes to this instance", () => {
  const list = datasetSnippets({ origin, slug: "flows", public: false, file });
  expect(code(list, "duckdb")).toContain("SCOPE 'https://data.example.com/'");
  expect(code(list, "duckdb")).toContain("?stream=1");
  expect(code(list, "curl")).toContain("authorization: Bearer");
});

test("without a table there is nothing to query", () => {
  const any = { path: "scan.zip", size: 1 };
  const list = datasetSnippets({ origin, slug: "scans", public: true, any });
  expect(list.map((s) => s.id)).toEqual(["python", "cli", "curl", "mcp"]);
  expect(shareSnippets(`${origin}/s/x`, undefined, any).map((s) => s.id)).toEqual(["curl"]);
});
