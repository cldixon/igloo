/**
 * What the landing page shows for each way in, all on one example dataset.
 * Keep these the same as the docs pages they link to, and as docs/spec.md.
 */
export interface Way {
  id: string;
  title: string;
  text: string;
  href: string;
  link: string;
  code: string;
}

export const WAYS: Way[] = [
  {
    id: "address",
    title: "A plain address",
    text: "Every file has a URL that doesn't change. DuckDB, pandas, Polars and curl read public ones with nothing to install.",
    href: "/docs/addresses/",
    link: "How addresses work",
    code: `-- in DuckDB
select station, avg(flow_cfs)
from 'https://data.example.com/flows/2026.parquet'
group by station;`,
  },
  {
    id: "cli",
    title: "Command line",
    text: "List, preview, query and download from a terminal or a script. SQL runs on your computer and fetches only the bytes it needs.",
    href: "/docs/command-line/",
    link: "All the commands",
    code: `igloo ls flows
igloo head flows/2026.parquet
igloo query "select max(flow_cfs) from flows"
igloo get flows`,
  },
  {
    id: "mcp",
    title: "MCP",
    text: "An agent can find a dataset, read its columns and look at rows before it writes a query.",
    href: "/docs/mcp/",
    link: "Connect an agent",
    code: `claude mcp add igloo -- igloo mcp`,
  },
  {
    id: "api",
    title: "HTTP API",
    text: "Listings, columns and previews as plain JSON, for whatever you build on top.",
    href: "/docs/api/",
    link: "Use the API",
    code: `curl https://data.example.com/api/v1/datasets/flows \\
  -H "Authorization: Bearer $IGLOO_TOKEN"`,
  },
  {
    id: "python",
    title: "Python",
    text: "One line from a name to a table, ready for pandas, Polars or DuckDB.",
    href: "/docs/python/",
    link: "Use it from Python",
    code: `import igloo

flows = igloo.load("data.example.com/flows")`,
  },
];
