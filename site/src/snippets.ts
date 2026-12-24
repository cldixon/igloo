/**
 * What the landing page shows for each way in, all on one example dataset.
 * Keep these the same as the docs pages they link to.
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
    id: "cli",
    title: "Command line",
    text: "List, preview and download from a terminal or a script. Every command can print JSON.",
    href: "/docs/command-line/",
    link: "All the commands",
    code: `igloo ls flows
igloo cat flows/2026.parquet --head 5
igloo get flows`,
  },
  {
    id: "mcp",
    title: "MCP",
    text: "Give an agent a token, and it can find a dataset, read its columns and look at rows before it writes a query.",
    href: "/docs/mcp/",
    link: "Connect an agent",
    code: `claude mcp add igloo -- igloo mcp`,
  },
  {
    id: "api",
    title: "HTTP API",
    text: "Plain JSON for listings and columns. Downloads are short-lived links straight to your bucket.",
    href: "/docs/api/",
    link: "Use the API",
    code: `curl https://data.example.com/api/datasets/flows \\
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
