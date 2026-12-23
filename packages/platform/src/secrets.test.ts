import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { JoseKey } from "@atproto/jwk-jose";
import { migrate } from "./migrate.ts";
import {
  OAUTH_MIGRATION,
  generateSigningJwk,
  oauthClientFor,
  sqlSessionStore,
  sqlStateStore,
} from "./oauth.ts";
import { SealedValueError, isSealed, openWith, sealer } from "./secrets.ts";
import { getSetting, setSetting } from "./settings.ts";
import type { SqlDatabase } from "./sql.ts";
import { createTestDb } from "./testing.ts";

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

  test("reads values from before encryption, but never sealed ones without the secret", async () => {
    expect(await openWith(sealer(SECRET), '{"old":1}')).toBe('{"old":1}');
    const sealed = await sealer(SECRET).seal("x");
    await expect(openWith(undefined, sealed)).rejects.toThrow("IGLOO_SECRET");
  });
});

describe("OAuth storage", () => {
  let db: SqlDatabase;
  let dispose: () => Promise<void>;
  beforeEach(async () => {
    ({ db, dispose } = await createTestDb());
    await migrate(db, [
      OAUTH_MIGRATION,
      {
        name: "settings",
        statements: ["CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)"],
      },
    ]);
  });
  afterEach(() => dispose());

  const session = async () =>
    ({
      dpopKey: await JoseKey.generate(["ES256"]),
      authMethod: { method: "none" },
      tokenSet: { sub: "did:plc:x", refresh_token: "refresh-me" },
    }) as never;

  test("sessions and sign-in state are encrypted at rest", async () => {
    const seal = sealer(SECRET);
    const store = sqlSessionStore(db, seal);
    await store.set("did:plc:x", await session());
    const raw = await db.prepare("SELECT value FROM oauth_sessions").first<string>("value");
    expect(isSealed(raw!)).toBe(true);
    expect((await store.get("did:plc:x"))?.tokenSet.refresh_token).toBe("refresh-me");

    const states = sqlStateStore(db, seal);
    const state = { verifier: "pkce", dpopKey: await JoseKey.generate(["ES256"]) };
    await states.set("s", state as never);
    const rawState = await db.prepare("SELECT value FROM oauth_states").first<string>("value");
    expect(isSealed(rawState!)).toBe(true);
    expect((await states.get("s"))?.verifier).toBe("pkce");
  });

  test("a session stored in the clear is still read", async () => {
    await sqlSessionStore(db).set("did:plc:x", await session());
    const back = await sqlSessionStore(db, sealer(SECRET)).get("did:plc:x");
    expect(back?.tokenSet.refresh_token).toBe("refresh-me");
  });

  const client = (seal?: ReturnType<typeof sealer>) =>
    oauthClientFor(db, "https://data.example.com", {
      scope: "atproto",
      clientName: "igloo",
      sealer: seal,
    });

  test("a generated signing key is encrypted at rest", async () => {
    expect((await client(sealer(SECRET))).jwks.keys).toHaveLength(1);
    expect(isSealed((await getSetting(db, "oauth_signing_jwk"))!)).toBe(true);
  });

  test("a signing key stored in the clear keeps working and becomes encrypted", async () => {
    const jwk = await generateSigningJwk("old-key");
    await setSetting(db, "oauth_signing_jwk", jwk);
    const seal = sealer(SECRET);
    expect((await client(seal)).jwks.keys[0]?.kid).toBe("old-key");
    const stored = (await getSetting(db, "oauth_signing_jwk"))!;
    expect(isSealed(stored)).toBe(true);
    expect(await seal.open(stored)).toBe(jwk);
  });
});
