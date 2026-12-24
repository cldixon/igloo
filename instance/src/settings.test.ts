import { describe, expect, test } from "bun:test";
import { s3Bucket } from "./s3.ts";
import { readSettings, SettingsError, type Env } from "./settings.ts";

const good: Env = {
  IGLOO_PUBLIC_URL: "https://data.example.com",
  IGLOO_SECRET: "0123456789abcdef0123456789abcdef",
  IGLOO_S3_ENDPOINT: "https://s3.example.com",
  IGLOO_S3_BUCKET: "files",
  IGLOO_S3_ACCESS_KEY_ID: "id",
  IGLOO_S3_SECRET_ACCESS_KEY: "s3cr3t-value",
};

const problems = async (change: Env): Promise<string[]> =>
  readSettings({ ...good, ...change }, s3Bucket).then(
    () => [],
    (error) => (error as SettingsError).problems,
  );

describe("readSettings", () => {
  test("the defaults", async () => {
    const settings = await readSettings(good, s3Bucket);
    expect(settings).toMatchObject({
      publicUrl: "https://data.example.com",
      dataDir: "/data",
      port: 8080,
      mode: "single",
      uploads: true,
      linkSeconds: 300,
      stream: false,
      mainSite: "https://igloo.cldixon.dev",
      bucket: { bucket: "files", region: "auto", readOnly: false },
    });
  });

  test("in multi mode uploads are off unless turned on", async () => {
    expect((await readSettings({ ...good, IGLOO_MODE: "multi" }, s3Bucket)).uploads).toBe(false);
    const on = { ...good, IGLOO_MODE: "multi", IGLOO_UPLOADS: "on" };
    expect((await readSettings(on, s3Bucket)).uploads).toBe(true);
  });

  test("an empty main site turns notifying off", async () => {
    expect(
      (await readSettings({ ...good, IGLOO_MAIN_SITE: "" }, s3Bucket)).mainSite,
    ).toBeUndefined();
  });

  test.each([
    [{ IGLOO_SECRET: undefined }, "IGLOO_SECRET is not set"],
    [{ IGLOO_SECRET: "x".repeat(31) }, "IGLOO_SECRET is too short"],
    [{ IGLOO_PUBLIC_URL: undefined }, "IGLOO_PUBLIC_URL is not set"],
    [{ IGLOO_PUBLIC_URL: "http://data.example.com" }, "IGLOO_PUBLIC_URL must be an https origin"],
    [{ IGLOO_PUBLIC_URL: "https://data.example.com/igloo" }, "IGLOO_PUBLIC_URL must be"],
    [{ IGLOO_PUBLIC_URL: "http://localhost:8080" }, "IGLOO_PUBLIC_URL must use 127.0.0.1"],
    [{ IGLOO_S3_BUCKET: undefined }, "IGLOO_S3_BUCKET is not set"],
    [{ IGLOO_S3_READ_ONLY: "yes" }, "IGLOO_S3_READ_ONLY must be 1 or 0"],
    [{ IGLOO_MODE: "many" }, "IGLOO_MODE must be single or multi"],
    [{ IGLOO_UPLOADS: "yes" }, "IGLOO_UPLOADS must be off or on"],
    [{ IGLOO_LINK_SECONDS: "3601" }, "IGLOO_LINK_SECONDS must be"],
    [{ IGLOO_SETUP_CODE: "1234" }, "IGLOO_SETUP_CODE must be at least 8"],
    [{ IGLOO_ADMIN_DIDS: "maya.test" }, "IGLOO_ADMIN_DIDS must be DIDs"],
    [{ PORT: "eighty" }, "PORT must be"],
  ] as [Env, string][])("%p is refused", async (change, message) => {
    const found = await problems(change);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(message);
  });

  test("every problem is reported at once, without repeating secrets", async () => {
    const found = await problems({ IGLOO_SECRET: "short-secret", IGLOO_S3_BUCKET: "", PORT: "-1" });
    expect(found).toHaveLength(3);
    expect(new SettingsError(found).message).not.toContain("short-secret");
  });
});
