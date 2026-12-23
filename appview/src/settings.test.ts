import { describe, expect, test } from "bun:test";
import { RateLimiter, clientKey } from "./limits.ts";
import { isPrivateAddress, safeFetch } from "./net.ts";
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

describe("addresses strangers choose", () => {
  test("private ones are recognised", () => {
    for (const a of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fd12::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
    ]) {
      expect({ a, private: isPrivateAddress(a) }).toEqual({ a, private: true });
    }
    for (const a of ["1.1.1.1", "172.32.0.1", "2606:4700::1111"]) {
      expect(isPrivateAddress(a)).toBe(false);
    }
  });

  test("are fetched only over https at public addresses, without redirects or endless bodies", async () => {
    const seen: RequestInit[] = [];
    const get = safeFetch({
      maxBytes: 10,
      resolve: async (host) => (host === "sneaky.test" ? ["1.1.1.1", "10.0.0.1"] : ["1.1.1.1"]),
      fetch: async (input, init) => {
        seen.push(init!);
        return new Response("x".repeat(String(input).includes("big") ? 11 : 10));
      },
    });
    for (const url of [
      "http://pds.test/",
      "https://localhost/",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://metadata.google.internal/",
      "https://redis/",
      "https://sneaky.test/",
    ]) {
      await expect(get(url)).rejects.toThrow("Refusing");
    }
    expect(seen).toEqual([]);
    expect(await (await get("https://pds.test/")).text()).toHaveLength(10);
    expect(seen[0]!.redirect).toBe("manual");
    await expect(get("https://pds.test/big")).rejects.toThrow("too large");
  });
});

describe("rate limits", () => {
  test("allow a burst, then refill evenly", () => {
    let now = 0;
    const limiter = new RateLimiter({ max: 3, perMs: 3000 }, () => now);
    expect([1, 2, 3].map(() => limiter.take("a"))).toEqual([0, 0, 0]);
    expect(limiter.take("a")).toBe(1);
    expect(limiter.take("b")).toBe(0);
    now = 1000;
    expect(limiter.take("a")).toBe(0);
    expect(limiter.take("a")).toBeGreaterThan(0);
  });

  test("count an IPv6 network as one caller", () => {
    expect(clientKey("2001:db8:1:2:3:4:5:6")).toBe(clientKey("2001:db8:1:2::9"));
    expect(clientKey("2001:db8:1:2::1")).not.toBe(clientKey("2001:db8:1:3::1"));
    expect(clientKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(clientKey("spoofed\nvalue")).toBe("unknown");
  });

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
