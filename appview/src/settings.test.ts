import { describe, expect, test } from "bun:test";
import { readSettings } from "./settings.ts";
import { testSite } from "./test/network.ts";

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
