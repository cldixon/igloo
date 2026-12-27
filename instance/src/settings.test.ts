import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings, secretOf, SettingsError, type Env } from "./settings.ts";

const s3: Env = {
  IGLOO_S3_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  IGLOO_S3_BUCKET: "files",
  IGLOO_S3_ACCESS_KEY_ID: "id",
  IGLOO_S3_SECRET_ACCESS_KEY: "s3cr3t-value",
};
const problems = (env: Env): string[] => {
  try {
    readSettings(env);
    return [];
  } catch (error) {
    return (error as SettingsError).problems;
  }
};

describe("readSettings", () => {
  test("nothing is required", () => {
    expect(readSettings({})).toEqual({ buckets: [], dataDir: "/data", port: 8080 });
  });

  test("Railway's own variables fill in the address and the proxy's header", () => {
    const env = { RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app", RAILWAY_ENVIRONMENT_ID: "1" };
    expect(readSettings(env)).toMatchObject({
      publicUrl: "https://x.up.railway.app",
      clientIpHeader: "x-real-ip",
    });
    const own = { ...env, IGLOO_PUBLIC_URL: "https://data.example.com/" };
    expect(readSettings(own).publicUrl).toBe("https://data.example.com");
  });

  test("a bucket is read-only unless it says write", () => {
    expect(readSettings(s3).buckets[0]).toMatchObject({
      provider: "r2",
      access: "read",
      prefix: "",
    });
    const more = { IGLOO_S3_ACCESS: "write", IGLOO_S3_PREFIX: "/data", IGLOO_S3_ENDPOINT: "" };
    expect(readSettings({ ...s3, ...more, IGLOO_S3_REGION: "eu-west-1" }).buckets[0]).toMatchObject(
      {
        provider: "s3",
        access: "write",
        prefix: "data/",
      },
    );
  });

  test.each([
    [{ IGLOO_SECRET: "x".repeat(31) }, "IGLOO_SECRET must be at least 32"],
    [{ IGLOO_PASSWORD: "short" }, "IGLOO_PASSWORD must be at least 10"],
    [{ IGLOO_SETUP_CODE: "1234" }, "IGLOO_SETUP_CODE must be at least 8"],
    [{ IGLOO_PUBLIC_URL: "https://data.example.com/igloo" }, "IGLOO_PUBLIC_URL must be"],
    [{ IGLOO_PUBLIC_URL: "data.example.com" }, "IGLOO_PUBLIC_URL must be"],
    [{ PORT: "eighty" }, "PORT must be"],
    [{ ...s3, IGLOO_S3_ACCESS: "Write" }, "IGLOO_S3_ACCESS must be read or write"],
    [{ ...s3, IGLOO_S3_BUCKET: "" }, "To connect a bucket, also set IGLOO_S3_BUCKET"],
    [{ ...s3, IGLOO_S3_ENDPOINT: "" }, "To connect a bucket, also set IGLOO_S3_ENDPOINT"],
    [{ IGLOO_CLIENT_IP_HEADER: "x real ip" }, "IGLOO_CLIENT_IP_HEADER must be"],
  ] as [Env, string][])("%p is refused", (env, message) => {
    const found = problems(env);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(message);
    expect(found[0]).not.toContain("s3cr3t-value");
  });

  test("every problem is reported at once", () => {
    expect(problems({ IGLOO_SECRET: "short", IGLOO_PASSWORD: "short", PORT: "-1" })).toHaveLength(
      3,
    );
  });
});

describe("secretOf", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "igloo-secret-"));
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  test("is made once, for the owner of the file alone", () => {
    const secret = secretOf({ buckets: [], dataDir, port: 0 });
    expect(secret.length).toBeGreaterThanOrEqual(32);
    expect(statSync(join(dataDir, "secret")).mode & 0o777).toBe(0o600);
    expect(secretOf({ buckets: [], dataDir, port: 0 })).toBe(secret);
    expect(readFileSync(join(dataDir, "secret"), "utf8").trim()).toBe(secret);
    expect(secretOf({ buckets: [], dataDir, port: 0, secret: "from outside" })).toBe(
      "from outside",
    );
  });

  test("a damaged file or an unwritable folder stops the start", () => {
    writeFileSync(join(dataDir, "secret"), "");
    expect(() => secretOf({ buckets: [], dataDir, port: 0 })).toThrow("damaged");
    expect(() => secretOf({ buckets: [], dataDir: "/proc/nowhere", port: 0 })).toThrow(
      "can't be written",
    );
  });
});
