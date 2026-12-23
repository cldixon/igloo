import { listDatasetSpaces } from "@igloo/spaces";
import { cookieName, webSessionCookie } from "@igloo/platform";
import { describe as group, expect, test } from "bun:test";
import { SetupCode } from "./auth/setup-code.ts";
import { describe } from "./util.ts";

group("the setup code", () => {
  test("a stranger who guesses is stopped, and the owner isn't", () => {
    const code = new SetupCode("the right code");
    for (let i = 0; i < 10; i++) expect(code.check("wrong", "203.0.113.1")).toBe(false);
    expect(code.check("the right code", "203.0.113.1")).toBe("limited");
    expect(code.check("the right code", "203.0.113.2")).toBe(true);
  });

  test("many strangers together are stopped too", () => {
    const code = new SetupCode("the right code");
    for (let i = 0; i < 100; i++) expect(code.check("wrong", `203.0.113.${i}`)).toBe(false);
    expect(code.check("wrong", "198.51.100.1")).toBe("limited");
  });
});

test("another server's error can't add lines to the log, or fill it", () => {
  const text = describe(
    new Error("bad\r\n2026-12-01 forged\u2028line", { cause: "x".repeat(5000) }),
  );
  expect(text).toStartWith("Error: bad 2026-12-01 forged line <- xxx");
  expect(text).toHaveLength(1000);
});

test("cookies are tied to the host on https", () => {
  expect(webSessionCookie("https://data.example.com")).toBe("__Host-igloo_session");
  expect(cookieName("http://127.0.0.1:3000", "a")).toBe("a");
});

test("a PDS whose lists never end is given up on", async () => {
  let calls = 0;
  const endless = async () => {
    calls++;
    const item = { space: "x", collection: "c", rkey: "r", cid: "c", value: {} };
    const items = Array.from({ length: 100 }, () => item);
    return { spaces: items, records: items, cursor: `${calls}` };
  };
  const owner = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  await expect(listDatasetSpaces(endless, owner)).rejects.toThrow("too many items");
  expect(calls).toBeLessThan(5000);
});
