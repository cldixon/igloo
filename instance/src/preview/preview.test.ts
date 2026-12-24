import { describe, expect, test } from "bun:test";
import type { Store } from "@igloo/storage";
import { ByteWriter, ParquetWriter, parquetWriteBuffer } from "hyparquet-writer";
import { flowsParquet } from "../../test/sample.ts";
import { ApiError } from "../errors.ts";
import { FileSpace } from "../files.ts";
import { compressionOf, formatOf } from "./format.ts";
import { preview } from "./index.ts";
import { parseDelimited } from "./text.ts";

/** One file, as the bucket would give it, counting what is read. */
function file(content: string | Uint8Array) {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const read = { bytes: 0 };
  const store = {
    head: async (key: string) => ({ key, size: bytes.length }),
    read: async (_: string, offset: number, length: number) => {
      read.bytes += length;
      return new Uint8Array(bytes.slice(offset, offset + length));
    },
  } as unknown as Store;
  return { space: new FileSpace(store, ""), read };
}
const show = (path: string, content: string | Uint8Array, rows = 20) =>
  preview(file(content).space, path, rows);
const why = (work: Promise<unknown>) =>
  work.then(
    () => "fine",
    (error) => (error instanceof ApiError ? error.code : String(error)),
  );

test("formats come from names, through compression", () => {
  expect(
    ["a.parquet", "b/A.CSV", "c.csv.gz", "d.ndjson", "e.txt", "csv", ".csv"].map(formatOf),
  ).toEqual(["parquet", "csv", "csv", "jsonl", undefined, undefined, undefined]);
  expect([compressionOf("c.csv.gz"), compressionOf("c.csv")]).toEqual(["gz", undefined]);
});

describe("delimited text", () => {
  test("quotes, breaks inside them, and every line ending", () => {
    expect(parseDelimited('a,"b ""x"" , y"\r\n"two\nlines",\n\n"",z\r1,2', ",", false)).toEqual([
      ["a", 'b "x" , y'],
      ["two\nlines", ""],
      ["", "z"],
      ["1", "2"],
    ]);
  });

  test("a record cut at the end is left out, quoted or not", () => {
    expect(parseDelimited("a,b\n1,2\n3,", ",", true)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseDelimited('a,b\n1,"2\n3,4\n', ",", true)).toEqual([["a", "b"]]);
  });

  test("types are measured", async () => {
    const answer = await show(
      "x.csv",
      "id,big,flow,ok,day,at,zip,none\n1,9007199254740993,1.5,true,2026-05-01,2026-05-01T00:00:00Z,A1,\n2,-4,2,FALSE,2026-05-02,2026-05-02 10:30,7,\n,,,,,,,\n",
    );
    expect(answer.columns.map((c) => c.type)).toEqual([
      "BIGINT",
      "BIGINT",
      "DOUBLE",
      "BOOLEAN",
      "DATE",
      "TIMESTAMP",
      "VARCHAR",
      "VARCHAR",
    ]);
    expect(answer.rows[0]).toEqual([
      "1",
      "9007199254740993",
      1.5,
      true,
      "2026-05-01",
      "2026-05-01T00:00:00Z",
      "A1",
      null,
    ]);
    expect(answer.rows[2]!.every((cell) => cell === null)).toBe(true);
    expect(answer).toMatchObject({ rowCount: 3, sampled: false, format: "csv" });
  });

  test("other delimiters, no header, uneven records and doubled names", async () => {
    expect((await show("x.csv", "a;b\n1,5;2\n")).columns.map((c) => c.name)).toEqual(["a", "b"]);
    expect((await show("x.tsv", "a\tb,c\n1\t2\n")).columns.map((c) => c.name)).toEqual([
      "a",
      "b,c",
    ]);
    expect(await show("x.csv", "1,2\n3,4\n")).toMatchObject({
      columns: [{ name: "column0" }, { name: "column1" }],
      rowCount: 2,
    });
    const uneven = await show("x.csv", "a,a,\n1\n1,2,3,4\n");
    expect(uneven.columns.map((c) => c.name)).toEqual(["a", "a_1", "column2", "column3"]);
    expect(uneven.rows).toEqual([
      ["1", null, null, null],
      ["1", "2", "3", "4"],
    ]);
    // Years are names here, although they are numbers.
    expect((await show("x.csv", "site,2025,2026\na,1,2\n")).columns[1]!.name).toBe("2025");
  });

  test("only the first MiB of a large file is read, and it says so", async () => {
    const { space, read } = file(`a,b\n${"1,some text\n".repeat(200_000)}`);
    const answer = await preview(space, "x.csv", 5);
    expect(answer).toMatchObject({ sampled: true, columns: [{ type: "BIGINT" }, {}] });
    expect(answer.rows).toHaveLength(5);
    expect(answer.rowCount).toBeUndefined();
    expect(read.bytes).toBe(1024 * 1024);
  });

  test("gzip, whole, cut, and not gzip at all", async () => {
    const whole = await show("x.csv.gz", new Uint8Array(Bun.gzipSync("a\n1\n")));
    expect(whole).toMatchObject({ rowCount: 1, sampled: false });
    const noise = Array.from({ length: 200_000 }, () => `${Math.random()}\n`).join("");
    const cut = await show("x.csv.gz", new Uint8Array(Bun.gzipSync(`a\n${noise}`)), 3);
    expect(cut).toMatchObject({ sampled: true, columns: [{ name: "a", type: "DOUBLE" }] });
    // Small packed, enormous unpacked: only the start is unpacked.
    const bomb = await show("x.csv.gz", new Uint8Array(Bun.gzipSync("a\n1\n".repeat(20_000_000))));
    expect(bomb.sampled).toBe(true);
    expect(await why(show("x.csv.gz", "a\n1\n"))).toBe("NotATable");
  });

  test("an empty file is an empty table", async () => {
    expect(await show("x.csv", "")).toMatchObject({ columns: [], rows: [], rowCount: 0 });
  });
});

test("JSON Lines", async () => {
  const answer = await show(
    "x.jsonl",
    '{"id":9007199254740993,"zip":"02139","day":"2026-05-01"}\n\n{"id":2,"tags":["a",1],"x":1.5}\n',
  );
  expect(answer.columns).toEqual([
    { name: "id", type: "BIGINT" },
    { name: "zip", type: "VARCHAR" },
    { name: "day", type: "DATE" },
    { name: "tags", type: "VARCHAR" },
    { name: "x", type: "DOUBLE" },
  ]);
  expect(answer.rows).toEqual([
    ["9007199254740993", "02139", "2026-05-01", null, null],
    ["2", null, null, '["a",1]', 1.5],
  ]);
  expect(await why(show("x.jsonl", '{"a":1}\nnope\n'))).toBe("NotATable");
});

describe("Parquet", () => {
  test("types and rows, zstd too", async () => {
    for (const zstd of [false, true]) {
      const { space, read } = file(flowsParquet(5000, zstd));
      const answer = await preview(space, "x.parquet", 2);
      expect(answer).toMatchObject({ rowCount: 5000, sampled: false, format: "parquet" });
      expect(answer.columns.map((c) => c.type)).toEqual([
        "TIMESTAMP",
        "BIGINT",
        "VARCHAR",
        "DOUBLE",
        "BOOLEAN",
      ]);
      expect(answer.rows[0]).toEqual([
        "2026-05-01T00:00:00.000Z",
        "9007199254740993",
        "elk-creek",
        100,
        true,
      ]);
      expect(answer.rows).toHaveLength(2);
      expect(read.bytes).toBeGreaterThan(0);
    }
  });

  test("decimals keep their digits, and times are times", async () => {
    const bytes = new Uint8Array(
      parquetWriteBuffer({
        schema: [
          { name: "root", num_children: 4 },
          {
            name: "price",
            type: "INT64",
            converted_type: "DECIMAL",
            precision: 18,
            scale: 2,
            repetition_type: "REQUIRED",
          },
          {
            name: "at",
            type: "INT64",
            logical_type: { type: "TIME", isAdjustedToUTC: false, unit: "MICROS" },
            repetition_type: "REQUIRED",
          },
          { name: "day", type: "INT32", converted_type: "DATE", repetition_type: "REQUIRED" },
          { name: "raw", type: "BYTE_ARRAY", repetition_type: "REQUIRED" },
        ],
        columnData: [
          { name: "price", data: [123456789012345678n, -5n] },
          { name: "at", data: [3_600_000_001n, 0n] },
          { name: "day", data: [new Date("2026-05-01"), new Date("1969-12-31")] },
          { name: "raw", data: [new Uint8Array([1, 2]), new Uint8Array([])] },
        ],
      }),
    );
    const answer = await show("x.parquet", bytes);
    expect(answer.columns.map((c) => c.type)).toEqual(["DECIMAL(18,2)", "TIME", "DATE", "BLOB"]);
    expect(answer.rows).toEqual([
      ["1234567890123456.78", "01:00:00.000001", "2026-05-01", "<2 bytes>"],
      ["-0.05", "00:00:00.000", "1969-12-31", "<0 bytes>"],
    ]);
  });

  test("a damaged file is not a table", async () => {
    expect(await why(show("x.parquet", "PAR1 nonsense"))).toBe("NotATable");
    expect(await why(show("x.parquet", ""))).toBe("NotATable");
    const bytes = flowsParquet();
    bytes.fill(0, 4, bytes.length / 4);
    expect(await why(show("x.parquet", bytes))).toBe("NotATable");
  });

  test("a few bytes that claim to be billions don't take the server along", async () => {
    // A footer whose schema is a list of 2^30 columns, and then ends.
    const footer = [0x15, 0x02, 0x19, 0xfc, 0x80, 0x80, 0x80, 0x80, 0x04];
    const size = [footer.length, 0, 0, 0];
    const magic = [...new TextEncoder().encode("PAR1")];
    const bomb = new Uint8Array([...magic, ...footer, ...size, ...magic]);
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 10);
    expect(await why(show("x.parquet", bomb))).toBe("TooLarge");
    clearInterval(ticking);
    expect(ticks).toBeGreaterThan(5);
    expect(process.memoryUsage.rss()).toBeLessThan(768 * 1024 * 1024);
  }, 40_000);

  test("a column of less than nothing doesn't raise what may be read", async () => {
    const out = new ByteWriter();
    const writer = new ParquetWriter({
      writer: out,
      schema: [
        { name: "root", num_children: 2 },
        { name: "a", type: "INT64", repetition_type: "REQUIRED" },
        { name: "b", type: "INT64", repetition_type: "REQUIRED" },
      ],
    });
    writer.write({ columnData: ["a", "b"].map((name) => ({ name, data: [1n, 2n] })) });
    const sizes = [-(10n ** 12n), 10n ** 11n];
    writer.row_groups[0]!.columns.forEach((column, i) => {
      column.meta_data!.total_compressed_size = sizes[i]!;
      column.offset_index_offset = undefined;
    });
    writer.finish();
    const { space, read } = file(new Uint8Array(out.getBuffer()));
    expect(await why(preview(space, "x.parquet", 1))).not.toBe("fine");
    expect(read.bytes).toBeLessThan(96 * 1024 * 1024);
  });
});

test("a short row in a wide table costs what it holds", async () => {
  const wide = `${",".repeat(1999)}x\n${"1\n".repeat(400_000)}`;
  const lines = Array.from({ length: 80_000 }, (_, i) => `{"${i % 2000}":1}`).join("\n");
  const before = performance.now();
  for (const [name, text] of [
    ["x.csv", wide],
    ["x.jsonl", lines],
  ] as const) {
    const { columns, rows } = await show(name, text, 3);
    expect([columns.length, rows.length, rows[0]!.length]).toEqual([2000, 3, 2000]);
  }
  expect(performance.now() - before).toBeLessThan(3000);
});

test("nothing else is a table, and long texts are cut", async () => {
  for (const name of ["a.txt", "a.json", "a.arrow", "a.csv.zst", "a.parquet.gz"]) {
    expect(await why(show(name, "x"))).toBe("NotATable");
  }
  const { rows } = await show("x.csv", `a\n${"y".repeat(5000)}\n`);
  expect((rows[0]![0] as string).length).toBe(2001);
});
