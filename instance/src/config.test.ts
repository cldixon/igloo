import type { Bucket } from "@igloo/api";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asConfig } from "../web/src/lib/providers.ts";
import { readConfig } from "./config.ts";

const env = { KEY_ID: "id", KEY_SECRET: "s3cr3t-value" };
const read = (config: string) => {
  const problems: string[] = [];
  return { buckets: readConfig(config, env, problems), problems };
};
const KEYS = "accessKeyId: ${KEY_ID}\n    secretAccessKey: ${KEY_SECRET}";
const one = (settings: string) => `buckets:\n  research:\n    ${settings}\n    ${KEYS}\n`;

describe("readConfig", () => {
  const folder = mkdtempSync(join(tmpdir(), "igloo-config-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  test("several buckets, from a file or as the value itself", () => {
    const text = `${one("endpoint: https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com\n    bucket: data")}
  archive:
    region: us-east-1
    bucket: old-files
    prefix: /public
    access: write
    delivery: stream
    pathStyle: true
    ${KEYS}
`;
    const path = join(folder, "igloo.yaml");
    writeFileSync(path, text);
    const { buckets, problems } = read(path);
    expect(problems).toEqual([]);
    const keys = { accessKeyId: "id", secretAccessKey: "s3cr3t-value" };
    expect(buckets).toEqual([
      {
        name: "research",
        provider: "r2",
        endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
        bucket: "data",
        prefix: "",
        access: "read",
        ...keys,
      },
      {
        name: "archive",
        provider: "s3",
        region: "us-east-1",
        bucket: "old-files",
        prefix: "public/",
        access: "write",
        delivery: "stream",
        pathStyle: true,
        ...keys,
      },
    ]);
    expect(read(text).buckets).toEqual(buckets);
    expect(read(JSON.stringify(Bun.YAML.parse(text))).buckets).toEqual(buckets);
  });

  test("an empty file has no buckets", () => {
    const path = join(folder, "empty.yaml");
    writeFileSync(path, "# nothing yet\n");
    expect(read(path)).toEqual({ buckets: [], problems: [] });
  });

  test.each([
    ["/nowhere/igloo.yaml", "which can't be read"],
    ["buckets: [\n", "isn't valid YAML or JSON"],
    ["buckets:\n  - research\n", "buckets must be a list of settings by name"],
    ["bucket: {}\n", "has settings Igloo doesn't know: bucket"],
    [one("bucket: data"), "buckets.research needs an endpoint"],
    [one("region: us-east-1"), "buckets.research.bucket is missing"],
    [one("region: us-east-1\n    bucket: 2026"), "buckets.research.bucket must be text"],
    [one("region: us-east-1\n    bucket: a\n    acess: write"), "doesn't know: acess"],
    [one("region: us-east-1\n    bucket: a\n    access: all"), "access must be read or write"],
    [one("region: us-east-1\n    bucket: ${NOPE}"), "needs the variable NOPE, which isn't set"],
    [one("region: us-east-1\n    bucket: a").replace("research", "default"), "kept for IGLOO_S3_*"],
    [one("region: us-east-1\n    bucket: a").replace("research", "My Data"), "must be lowercase"],
    [
      one("region: us-east-1\n    bucket: a").replace("${KEY_SECRET}", "s3cr3t-value"),
      "secretAccessKey must name a variable",
    ],
  ])("%p is refused", (config, message) => {
    const { buckets, problems } = read(config);
    expect(buckets).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(message);
    expect(problems[0]).not.toContain("s3cr3t-value");
  });
});

test("a connected bucket as a file is what the server reads, without its key", () => {
  const bucket: Bucket = {
    name: "field-data",
    provider: "s3",
    region: "eu-west-1",
    bucket: "2026.10",
    prefix: "raw: x/",
    access: "write",
    delivery: "stream",
    keyHint: "AKIA",
    managed: false,
    datasets: 0,
    createdAt: "2026-12-27T00:00:00Z",
  };
  const some = { FIELD_DATA_ACCESS_KEY_ID: "id", FIELD_DATA_SECRET_ACCESS_KEY: "secret" };
  for (const more of [{}, { name: "2026", provider: "minio", endpoint: "http://nas.local:9000" }]) {
    const {
      name,
      region,
      bucket: b,
      prefix,
      access,
      delivery,
      endpoint,
    } = { ...bucket, ...more } as Bucket;
    const text = asConfig({ ...bucket, ...more } as Bucket);
    expect(text).not.toContain("AKIA");
    const problems: string[] = [];
    const vars = { ...some, _2026_ACCESS_KEY_ID: "id", _2026_SECRET_ACCESS_KEY: "secret" };
    expect(readConfig(text, vars, problems)[0]).toMatchObject({
      name,
      region,
      bucket: b,
      prefix,
      access,
      delivery,
      accessKeyId: "id",
      secretAccessKey: "secret",
      ...(endpoint && { endpoint }),
    });
    expect(problems).toEqual([]);
  }
});
