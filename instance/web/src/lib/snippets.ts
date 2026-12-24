/** Code that uses a dataset from other tools, with this instance's real address in it. */
import type { FileEntry } from "@igloo/api";
import { queryable, reader } from "@igloo/query";
import { encodePath } from "./text.ts";

export type Snippet = { id: string; tab: string; code: string; note?: string };

/** How tools name something here: the host, or the whole address without https. */
export const hostName = (origin: string) => origin.replace(/^https:\/\//, "");

const TOKEN_NOTE =
  "This dataset is private, so put an access token in place of igloo_…. The owner makes those in the console.";

export function datasetSnippets(options: {
  origin: string;
  slug: string;
  public: boolean;
  /** The first file DuckDB can read, for an example. */
  file?: FileEntry;
  /** Any file, when none can be read as a table. */
  any?: FileEntry;
}): Snippet[] {
  const { origin, slug, file } = options;
  const name = `${hostName(origin)}/${slug}`;
  const isPrivate = !options.public;
  const note = isPrivate ? TOKEN_NOTE : undefined;
  const one = file ?? options.any;
  const out: Snippet[] = [];
  if (file && queryable(file.format)) {
    // Streamed, so that the token never goes along to the bucket.
    const url = `${origin}/${slug}/${encodePath(file.path)}${isPrivate ? "?stream=1" : ""}`;
    const secret = `CREATE SECRET (
  TYPE http,
  BEARER_TOKEN 'igloo_…',
  SCOPE '${origin}/'
);

`;
    out.push({
      id: "duckdb",
      tab: "DuckDB",
      code: `${isPrivate ? secret : ""}SELECT *\nFROM ${reader(url, file.format)}\nLIMIT 10;`,
      note,
    });
  }
  out.push(
    {
      id: "python",
      tab: "Python",
      code: `# pip install igloo-data\nimport igloo\n\n${
        file ? `table = igloo.load("${name}")` : `igloo.dataset("${name}").download("${slug}")`
      }`,
      note: isPrivate
        ? "This dataset is private. Run igloo login first, or pass token=."
        : undefined,
    },
    {
      id: "cli",
      tab: "Terminal",
      code: `${isPrivate ? `igloo login ${hostName(origin)}\n` : ""}igloo info ${name}\nigloo get ${name}`,
    },
  );
  if (one) {
    out.push({
      id: "curl",
      tab: "curl",
      code: `curl -LO ${isPrivate ? "-H 'authorization: Bearer igloo_…' \\\n  " : ""}'${origin}/${slug}/${encodePath(one.path).replaceAll("'", "%27")}'`,
      note,
    });
  }
  out.push(mcpSnippet(origin, isPrivate));
  return out;
}

export function mcpSnippet(origin: string, isPrivate = false): Snippet {
  return {
    id: "mcp",
    tab: "MCP",
    code: `${origin}/mcp`,
    note: `Add this address to an AI tool that takes MCP servers, and it can look through ${
      isPrivate
        ? "what your token may read. Send the token as an authorization header: Bearer igloo_…."
        : "the public datasets here."
    }`,
  };
}

/** A share link's files work anywhere an address does. */
export function shareSnippets(address: string, file?: FileEntry, any?: FileEntry): Snippet[] {
  const out: Snippet[] = [];
  if (file && queryable(file.format)) {
    const url = `${address}/${encodePath(file.path)}`;
    out.push({
      id: "duckdb",
      tab: "DuckDB",
      code: `SELECT *\nFROM ${reader(url, file.format)}\nLIMIT 10;`,
    });
    const read = { parquet: "read_parquet", csv: "read_csv", tsv: "read_csv" }[file.format];
    if (read) {
      out.push({
        id: "python",
        tab: "Python",
        code: `import pandas as pd\n\ntable = pd.${read}(${JSON.stringify(url)}${file.format === "tsv" ? ', sep="\\t"' : ""})`,
      });
    }
  }
  const one = file ?? any;
  if (one) {
    const url = `${address}/${encodePath(one.path)}`.replaceAll("'", "%27");
    out.push({ id: "curl", tab: "curl", code: `curl -LO '${url}'` });
  }
  return out;
}
