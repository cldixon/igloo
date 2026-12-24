/** A small bucket of believable files, for tests and `bun run dev`. */
import { parquetWriteBuffer } from "hyparquet-writer";

const START = Date.UTC(2026, 4, 1);
const SITES = ["elk-creek", "fox-river", "gull-lake"];

/** Hourly flow at three gauges: every kind of value a preview has to show. */
export function flowsParquet(rows = 600, zstd = false): Uint8Array<ArrayBuffer> {
  const each = <T>(make: (i: number) => T) => Array.from({ length: rows }, (_, i) => make(i));
  return new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: "at", data: each((i) => new Date(START + i * 3_600_000)), type: "TIMESTAMP" },
        { name: "id", data: each((i) => 9007199254740993n + BigInt(i)), type: "INT64" },
        { name: "site", data: each((i) => SITES[i % 3]!), type: "STRING" },
        {
          name: "flow",
          data: each((i) => (i % 10 === 9 ? null : Math.round(1000 + 300 * Math.sin(i / 9)) / 10)),
          type: "DOUBLE",
        },
        { name: "checked", data: each((i) => i % 2 === 0), type: "BOOLEAN" },
      ],
      ...(zstd && {
        codec: "ZSTD",
        compressors: { ZSTD: (bytes: Uint8Array) => new Uint8Array(Bun.zstdCompressSync(bytes)) },
      }),
    }),
  );
}

export function sampleFiles(): Record<string, string | Uint8Array> {
  const days = Array.from({ length: 31 }, (_, i) => `2026-05-${String(i + 1).padStart(2, "0")}`);
  return {
    "flows/README.md":
      "# River flows\n\nHourly flow at three gauges, in cubic feet per second.\n\n| Column | Meaning |\n| --- | --- |\n| `at` | When it was measured |\n| `flow` | Cubic feet per second |\n",
    "flows/gauges.csv":
      'site,name,opened,elevation\nelk-creek,"Elk Creek, upper",1987-06-01,2104.5\nfox-river,Fox River,1990-10-12,\ngull-lake,"The ""old"" Gull Lake gauge",2001-04-30,1811\n',
    "flows/2026/april.parquet": flowsParquet(300),
    "flows/2026/may.parquet": flowsParquet(600, true),
    "rainfall/daily.csv": `day,site,mm\n${days.map((day, i) => `${day},${SITES[i % 3]},${((i * 37) % 90) / 10}`).join("\n")}\n`,
    "rainfall/2025.csv.gz": new Uint8Array(
      Bun.gzipSync(
        `day,mm\n${days.map((day, i) => `${day.replace("2026", "2025")},${i}`).join("\n")}\n`,
      ),
    ),
    "Field Notes/visits.jsonl":
      '{"day":"2026-05-02","site":"elk-creek","by":"Maya","minutes":45}\n{"day":"2026-05-09","site":"fox-river","by":"Sam","minutes":30,"tags":["ice","battery"]}\n',
    "Field Notes/photo.txt": "Not a photo.\n",
    "photos/2026/elk-creek.jpg": "not really a photo",
    "notes.txt": "Nothing to see.\n",
  };
}
