import { describe, expect, test } from "bun:test";
import { sealer, SealedValueError } from "./secrets.ts";
import { generateToken, hashToken, sameText } from "./tokens.ts";

const SECRET = "correct horse battery staple, 32+ characters";
const OTHER = "a different secret that is also long enough";

describe("sealer", () => {
  test("round-trips text, differently each time", async () => {
    const { seal, open } = sealer(SECRET);
    for (const text of ["", "token", "snow ❄️ ".repeat(500)]) {
      const sealed = await seal(text);
      expect(sealed).toMatch(/^v1\.[A-Za-z0-9_-]+$/);
      expect(await sealer(SECRET).open(sealed)).toBe(text);
      expect(await seal(text)).not.toBe(sealed);
      expect(await open(await seal(text))).toBe(text);
    }
  });

  test("detects any changed byte, truncation and junk", async () => {
    const { seal, open } = sealer(SECRET);
    const sealed = await seal("secret");
    const bytes = Buffer.from(sealed.slice(3), "base64url");
    for (let i = 0; i < bytes.length; i++) {
      const changed = Buffer.from(bytes);
      changed[i]! ^= 1;
      await expect(open(`v1.${changed.toString("base64url")}`)).rejects.toThrow(SealedValueError);
    }
    for (const bad of [sealed.slice(0, -4), "v1.", "v1.!!!", "v2" + sealed.slice(2), "secret"]) {
      await expect(open(bad)).rejects.toThrow(SealedValueError);
    }
  });

  test("another secret can't open it", async () => {
    const sealed = await sealer(SECRET).seal("secret");
    await expect(sealer(OTHER).open(sealed)).rejects.toThrow("IGLOO_SECRET");
  });

  test("refuses short secrets", () => {
    expect(() => sealer("x".repeat(31))).toThrow("32");
    expect(() => sealer("")).toThrow("32");
    expect(() => sealer(undefined as never)).toThrow("32");
    sealer("x".repeat(32));
  });
});

describe("tokens", () => {
  test("are 43 URL-safe characters, never the same twice", () => {
    expect(generateToken()).toMatch(/^[\w-]{43}$/);
    expect(generateToken()).not.toBe(generateToken());
    expect(hashToken("a")).toBe(hashToken("a"));
    expect(hashToken("a")).not.toBe(hashToken("b"));
  });

  test("texts of any length compare", () => {
    expect(sameText("secret", "secret")).toBe(true);
    expect(sameText("secret", "secre")).toBe(false);
    expect(sameText("", "secret")).toBe(false);
  });
});
