import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { TestSite } from "./network.ts";

let caller = 0;

/** A real MCP client talking to the site's handler. */
export async function mcpClient({ site }: Pick<TestSite, "site">): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  const address = `192.0.2.${++caller % 250}`;
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://site.test/mcp"), {
      fetch: async (url, init) => site.fetch(new Request(url, init as RequestInit), address),
    }),
  );
  return client;
}

export async function callTool(t: Pick<TestSite, "site">, name: string, args: object) {
  const client = await mcpClient(t);
  try {
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
    const [content] = result.content as { type: string; text: string }[];
    return { text: content!.text, isError: result.isError === true };
  } finally {
    await client.close();
  }
}
