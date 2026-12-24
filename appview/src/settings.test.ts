import { describe, expect, test } from "bun:test";
import { readSettings } from "./settings.ts";
import { ALICE, testSite } from "./test/network.ts";

const base = { IGLOO_PUBLIC_URL: "https://site.test", IGLOO_SECRET: "s".repeat(32) };

describe("settings", () => {
  test("defaults follow the spec", () => {
    expect(readSettings(base)).toMatchObject({
      publicUrl: "https://site.test",
      dataDir: "/data",
      port: 8080,
      reportEmail: null,
      jetstream: {
        enabled: false,
        url: "wss://jetstream2.us-east.bsky.network/xrpc/network.bsky.jetstream.subscribeEvents",
      },
      clientIpHeader: null,
      allowLoopback: false,
    });
  });

  test("a mistake stops the server with the setting's name", () => {
    const bad: [string, string][] = [
      ["IGLOO_PUBLIC_URL", ""],
      ["IGLOO_PUBLIC_URL", "http://site.test"],
      ["IGLOO_PUBLIC_URL", "https://site.test/path"],
      ["IGLOO_SECRET", "short"],
      ["IGLOO_ADMIN_DIDS", "alice.test"],
      ["PORT", "web"],
      ["IGLOO_HANDLE_RESOLVER", "pds.test"],
      ["IGLOO_JETSTREAM_MAX_KBPS", "0"],
      ["IGLOO_JETSTREAM_MAX_KBPS", "lots"],
    ];
    for (const [name, value] of bad) {
      expect(() => readSettings({ ...base, [name]: value })).toThrow(name);
    }
    expect(readSettings({ ...base, IGLOO_RELAY_URL: "" }).relayUrl).toBeNull();
    expect(readSettings({ ...base, RAILWAY_ENVIRONMENT_ID: "x" }).clientIpHeader).toBe("x-real-ip");
  });
});

describe("IGLOO_HANDLE_RESOLVER", () => {
  const RESOLVER = "https://pds.private.test";
  const lookups = (calls: string[]) =>
    calls.map((c) => new URL(c)).filter((u) => /resolveHandle$|^\/dns-query$/.test(u.pathname));
  const login = (t: Awaited<ReturnType<typeof testSite>>) =>
    t.get("/login", {
      method: "POST",
      headers: { origin: "https://site.test" },
      body: new URLSearchParams({ handle: "alice.test" }),
    });

  test("is the only one asked, by the indexer and by signing in", async () => {
    const t = await testSite({ IGLOO_HANDLE_RESOLVER: RESOLVER });
    t.net.addAccount(ALICE, "alice.test");
    const uri = t.net.publish(ALICE, "wiki");
    await t.site.indexer.indexRecord(uri);
    expect(lookups(t.net.calls).map((u) => u.origin)).toEqual([RESOLVER]);
    expect((await t.site.store.owner(ALICE))?.handle).toBe("alice.test");
    t.net.calls.length = 0;
    // The made-up network has no sign-in pages, so it ends after the handle's lookup.
    await login(t);
    expect(lookups(t.net.calls).map((u) => u.origin)).toEqual([RESOLVER]);
    expect(
      t.net.calls.some((c) => c.endsWith(encodeURIComponent(ALICE)) || c.endsWith(ALICE)),
    ).toBe(true);
    await t.dispose();
  });

  test("without it, DNS comes first", async () => {
    const t = await testSite();
    t.net.addAccount(ALICE, "alice.test");
    await login(t);
    expect(lookups(t.net.calls)[0]?.hostname).toBe("cloudflare-dns.com");
    await t.dispose();
  });
});

describe("rate limits", () => {
  test("a forwarded address counts only when a proxy is trusted to set it", async () => {
    for (const [env, expected] of [
      [{}, 429],
      [{ IGLOO_CLIENT_IP_HEADER: "x-real-ip" }, 400],
    ] as const) {
      const t = await testSite(env);
      let last = 0;
      for (let i = 0; i < 61; i++) {
        const response = await t.get("/xrpc/dev.cldixon.igloo.notifyRecord", {
          method: "POST",
          headers: { "x-real-ip": `198.51.100.${i}`, "content-type": "application/json" },
          body: "{}",
        });
        last = response.status;
      }
      expect(last).toBe(expected);
      await t.dispose();
    }
  });
});
