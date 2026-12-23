import { describe, expect, test } from "bun:test";
import { isPrivateAddress, safeFetch } from "./net.ts";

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

  test("this machine can be allowed for development, and nothing else private with it", async () => {
    const get = safeFetch({ allowLoopback: true, fetch: async () => new Response("ok") });
    for (const url of ["http://localhost:2583/", "http://127.0.0.1:9000/", "https://[::1]/"]) {
      expect(await (await get(url)).text()).toBe("ok");
    }
    for (const url of ["http://10.0.0.1/", "https://169.254.169.254/", "http://pds.test/"]) {
      await expect(get(url)).rejects.toThrow("Refusing");
    }
  });

  test("an origin the operator named is allowed, and only that origin", async () => {
    const get = safeFetch({
      trusted: ["https://pds.home.arpa"],
      resolve: async () => ["192.168.1.10"],
      fetch: async () => new Response("ok"),
    });
    expect((await get("https://pds.home.arpa/xrpc/x")).ok).toBe(true);
    await expect(get("https://pds.home.arpa:8443/")).rejects.toThrow("Refusing");
    await expect(get("https://nas.home.arpa/")).rejects.toThrow("Refusing");
  });

  test("an answer that never ends is given up on, with or without the caller's own limit", async () => {
    using server = Bun.serve({
      port: 0,
      fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)) })),
    });
    const get = safeFetch({ allowLoopback: true, timeoutMs: 100 });
    await expect(get(server.url)).rejects.toThrow();
    const patient = safeFetch({ allowLoopback: true });
    await expect(patient(server.url, { signal: AbortSignal.timeout(100) })).rejects.toThrow();
  });
});
