/**
 * Calls tools of an MCP server the way a client does, over stdio, and prints what they answer.
 *
 *   bun scripts/mcp-call.ts '<JSON array of [tool, arguments]>' <command> [arguments…]
 *
 * Fails if a tool does, or if the server does not end when its input closes.
 */
const [calls, ...command] = process.argv.slice(2);
if (!calls || command.length === 0) {
  console.error("usage: bun scripts/mcp-call.ts '[[\"describe\",{\"name\":\"a.com/b\"}]]' igloo mcp");
  process.exit(2);
}

const server = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const answers = server.stdout.pipeThrough(new TextDecoderStream()).getReader();
let buffered = "";
let id = 0;

async function request(method: string, params: unknown): Promise<any> {
  const own = ++id;
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: own, method, params })}\n`);
  await server.stdin.flush();
  for (;;) {
    const end = buffered.indexOf("\n");
    if (end < 0) {
      const { value, done } = await answers.read();
      if (done) throw new Error("the server ended without an answer");
      buffered += value;
      continue;
    }
    const message = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    if (message.id !== own) continue;
    if (message.error) throw new Error(JSON.stringify(message.error));
    return message.result;
  }
}

let failed = false;
await request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "igloo-e2e", version: "0" },
});
server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
for (const [name, args] of JSON.parse(calls) as [string, unknown][]) {
  const result = await request("tools/call", { name, arguments: args });
  console.log(result.content.map((part: { text?: string }) => part.text).join("\n"));
  failed ||= result.isError === true;
}
server.stdin.end();
const timer = setTimeout(() => server.kill(), 10_000);
const code = await server.exited;
clearTimeout(timer);
process.exit(failed || code !== 0 ? 1 : 0);
