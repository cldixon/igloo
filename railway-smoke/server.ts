// Throwaway: proves Railway can build this repo and reach Postgres, a bucket
// and Jetstream. Never merge; delete with the Railway deploy-test service.
const checks: Record<string, () => Promise<unknown>> = {
  "/health": async () => ({ commit: Bun.env.RAILWAY_GIT_COMMIT_SHA ?? null }),
  "/db": async () => (await Bun.sql`select version()`)[0],
  "/bucket": async () => {
    const file = Bun.s3.file("smoke.txt");
    await file.write("hello igloo");
    return { range: await file.slice(6, 11).text() };
  },
  "/public": async () => {
    const url = `https://${Bun.env.RAILWAY_PUBLIC_DOMAIN}/health`;
    return { status: (await fetch(url)).status };
  },
  "/jetstream": () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(
        "wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=app.bsky.feed.post",
      );
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("no event in 10s"));
      }, 10_000);
      ws.onmessage = () => {
        clearTimeout(timer);
        ws.close();
        resolve({ received: true });
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("websocket error"));
      };
    }),
};

Bun.serve({
  port: Number(Bun.env.PORT ?? 3000),
  idleTimeout: 30,
  async fetch(req) {
    const check = checks[new URL(req.url).pathname];
    if (!check) return Response.json({ checks: Object.keys(checks) });
    try {
      return Response.json({ ok: true, result: await check() });
    } catch (e) {
      console.error(e);
      // The URL is public, so the detail stays in the logs.
      return Response.json({ ok: false }, { status: 500 });
    }
  },
});
console.log("smoke server up");

for (const [path, check] of Object.entries(checks)) {
  check().then(
    (result) => console.log(`check ${path} ok ${JSON.stringify(result)}`),
    (e) => console.error(`check ${path} failed ${e}`),
  );
}
