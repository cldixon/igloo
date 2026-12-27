import { describe, expect, test } from "bun:test";
import { readAddress, readPaste } from "./paste.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const R2_KEY = "9f2c41d07b3e4c5a8d6f1b2a3c4d5e6f";
const R2_SECRET = "ab".repeat(32);
// Made up, and in pieces so that secret scanners don't take them for real ones.
const AWS_KEY = ["AKIA", "QWERTYUIOPASDFGH"].join("");
const AWS_SECRET = ["not/a+real", "secret0000", "not/a+real", "secret0000"].join("");

describe("addresses", () => {
  const cases: [string, ReturnType<typeof readAddress>][] = [
    [
      `https://${ACCOUNT}.r2.cloudflarestorage.com/data-repo`,
      {
        provider: "r2",
        endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
        bucket: "data-repo",
      },
    ],
    [
      `https://${ACCOUNT}.eu.r2.cloudflarestorage.com`,
      { provider: "r2", endpoint: `https://${ACCOUNT}.eu.r2.cloudflarestorage.com` },
    ],
    [
      `https://dash.cloudflare.com/${ACCOUNT}/r2/default/buckets/data-repo/settings`,
      {
        provider: "r2",
        endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
        bucket: "data-repo",
      },
    ],
    [
      "https://my.data.s3.eu-west-1.amazonaws.com/raw/2026/",
      { provider: "s3", region: "eu-west-1", bucket: "my.data", prefix: "raw/2026/" },
    ],
    ["https://s3.us-east-2.amazonaws.com", { provider: "s3", region: "us-east-2" }],
    ["https://s3.amazonaws.com/my-data", { provider: "s3", bucket: "my-data" }],
    [
      "https://eu-west-1.console.aws.amazon.com/s3/buckets/my-data?region=eu-west-1&tab=objects",
      { provider: "s3", region: "eu-west-1", bucket: "my-data" },
    ],
    ["s3://my-data/raw/", { bucket: "my-data", prefix: "raw/" }],
    ["arn:aws:s3:::my-data", { provider: "s3", bucket: "my-data" }],
    ["gs://my-data", { provider: "gcs", bucket: "my-data" }],
    [
      "s3.us-west-004.backblazeb2.com",
      { provider: "b2", endpoint: "https://s3.us-west-004.backblazeb2.com", region: "us-west-004" },
    ],
    [
      "https://my-space.nyc3.digitaloceanspaces.com",
      {
        provider: "spaces",
        endpoint: "https://nyc3.digitaloceanspaces.com",
        region: "nyc3",
        bucket: "my-space",
      },
    ],
    [
      "https://my-data.t3.storage.dev",
      {
        provider: "tigris",
        endpoint: "https://t3.storage.dev",
        region: "auto",
        bucket: "my-data",
      },
    ],
    [
      "https://t3.storageapi.dev",
      { provider: "railway", endpoint: "https://t3.storageapi.dev", region: "auto" },
    ],
    [
      "https://storage.googleapis.com/my-data/a%20b/",
      {
        provider: "gcs",
        endpoint: "https://storage.googleapis.com",
        region: "auto",
        bucket: "my-data",
        prefix: "a b/",
      },
    ],
    ["https://example.com/", null],
    ["not an address", null],
    // Looks like a provider's name, but the host is someone else's.
    [`https://${ACCOUNT}.r2.cloudflarestorage.com.evil.test/x`, null],
  ];
  for (const [text, expected] of cases)
    test(text, () => expect(readAddress(text)).toEqual(expected));
});

describe("what people paste", () => {
  test(".env lines", () => {
    expect(
      readPaste(`
# storage
export AWS_ACCESS_KEY_ID="${AWS_KEY}"
AWS_SECRET_ACCESS_KEY='${AWS_SECRET}' # keep safe
AWS_REGION=eu-west-1
S3_BUCKET_NAME=my-data
`),
    ).toEqual({
      provider: "s3",
      region: "eu-west-1",
      bucket: "my-data",
      accessKeyId: AWS_KEY,
      secretAccessKey: AWS_SECRET,
    });
  });

  test("the IGLOO_S3_* settings of an older instance", () => {
    expect(
      readPaste(`IGLOO_S3_ENDPOINT=https://${ACCOUNT}.r2.cloudflarestorage.com
IGLOO_S3_BUCKET=data-repo
IGLOO_S3_ACCESS_KEY_ID=${R2_KEY}
IGLOO_S3_SECRET_ACCESS_KEY=${R2_SECRET}`),
    ).toEqual({
      provider: "r2",
      endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      bucket: "data-repo",
      accessKeyId: R2_KEY,
      secretAccessKey: R2_SECRET,
    });
  });

  test("an AWS credentials file", () => {
    expect(
      readPaste(`[default]
aws_access_key_id = ${AWS_KEY}
aws_secret_access_key = ${AWS_SECRET}
region = us-east-2`),
    ).toEqual({
      provider: "s3",
      region: "us-east-2",
      accessKeyId: AWS_KEY,
      secretAccessKey: AWS_SECRET,
    });
  });

  test("what aws configure shows", () => {
    expect(
      readPaste(`$ aws configure
AWS Access Key ID [None]: ${AWS_KEY}
AWS Secret Access Key [None]: ${AWS_SECRET}
Default region name [None]: us-west-2
Default output format [None]: json`),
    ).toEqual({
      provider: "s3",
      region: "us-west-2",
      accessKeyId: AWS_KEY,
      secretAccessKey: AWS_SECRET,
    });
  });

  test("the CSV file AWS offers", () => {
    expect(
      readPaste(`\ufeffAccess key ID,Secret access key\r\n${AWS_KEY},${AWS_SECRET}\r\n`),
    ).toEqual({
      provider: "s3",
      accessKeyId: AWS_KEY,
      secretAccessKey: AWS_SECRET,
    });
  });

  test("an R2 token page, ignoring the token's own value", () => {
    expect(
      readPaste(`igloo was successfully created
Token value
v1.0-abcdef0123456789abcdef01-0123456789
Click to copy
Use the following credentials for S3 clients:
Access Key ID
${R2_KEY}
Click to copy
Secret Access Key
${R2_SECRET}
Click to copy
Use jurisdiction-specific endpoints for S3 clients:
Default
https://${ACCOUNT}.r2.cloudflarestorage.com
Click to copy
European Union (EU)
https://${ACCOUNT}.eu.r2.cloudflarestorage.com`),
    ).toEqual({
      provider: "r2",
      endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      accessKeyId: R2_KEY,
      secretAccessKey: R2_SECRET,
    });
  });

  test("an R2 account ID and key, told apart by their labels", () => {
    expect(readPaste(`Account ID: ${ACCOUNT}\nAccess Key ID: ${R2_KEY}`)).toEqual({
      provider: "r2",
      endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
      accessKeyId: R2_KEY,
    });
    expect(readPaste(`CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}`)).toEqual({
      provider: "r2",
      endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
    });
  });

  test("Railway's variables, preferring the read-only key", () => {
    expect(
      readPaste(`BUCKET="igloo-data-x1y2"
ACCESS_KEY_ID="tid_writewritewrite"
SECRET_ACCESS_KEY="tsec_writewritewrite"
READ_ONLY_ACCESS_KEY_ID="tid_readreadread"
READ_ONLY_SECRET_ACCESS_KEY="tsec_readreadread"
REGION="auto"
ENDPOINT="https://t3.storageapi.dev"`),
    ).toEqual({
      provider: "railway",
      endpoint: "https://t3.storageapi.dev",
      region: "auto",
      bucket: "igloo-data-x1y2",
      accessKeyId: "tid_readreadread",
      secretAccessKey: "tsec_readreadread",
    });
  });

  test("a Backblaze key, whose secret is called applicationKey", () => {
    expect(
      readPaste(`keyID:
0051a2b3c4d5e6f0000000001
keyName:
igloo
S3 Endpoint:
s3.us-west-004.backblazeb2.com
applicationKey:
K005abcdefghijklmnopqrstuvwxyz1`),
    ).toEqual({
      provider: "b2",
      endpoint: "https://s3.us-west-004.backblazeb2.com",
      region: "us-west-004",
      accessKeyId: "0051a2b3c4d5e6f0000000001",
      secretAccessKey: "K005abcdefghijklmnopqrstuvwxyz1",
    });
  });

  test("JSON", () => {
    expect(
      readPaste(
        `{ "endpoint": "http://nas.local:9000", "accessKey": "igloo", "secretKey": "a-long-secret", "bucket": "data" }`,
      ),
    ).toEqual({
      provider: "minio",
      endpoint: "http://nas.local:9000",
      bucket: "data",
      accessKeyId: "igloo",
      secretAccessKey: "a-long-secret",
    });
  });

  test("two keys and nothing else", () => {
    expect(readPaste(`${AWS_KEY}\n${AWS_SECRET}`)).toEqual({
      provider: "s3",
      accessKeyId: AWS_KEY,
      secretAccessKey: AWS_SECRET,
    });
    expect(readPaste(`${R2_KEY} ${R2_SECRET}`)).toEqual({
      provider: "r2",
      accessKeyId: R2_KEY,
      secretAccessKey: R2_SECRET,
    });
  });

  test("one address", () => {
    expect(readPaste("https://storage.example.org/my-data")).toEqual({
      provider: "other",
      endpoint: "https://storage.example.org",
      bucket: "my-data",
    });
    expect(readPaste("https://key:se%2Fcret@storage.example.org/my-data")).toEqual({
      provider: "other",
      endpoint: "https://storage.example.org",
      bucket: "my-data",
      accessKeyId: "key",
      secretAccessKey: "se/cret",
    });
  });

  test("a key that will stop working is pointed out", () => {
    const pasted = readPaste(`AWS_ACCESS_KEY_ID=${AWS_KEY.replace("AKIA", "ASIA")}
AWS_SECRET_ACCESS_KEY=${AWS_SECRET}
AWS_SESSION_TOKEN=IQoJb3JpZ2luX2VjE`);
    expect(pasted.temporary).toBe(true);
    expect(Object.values(pasted)).not.toContain("IQoJb3JpZ2luX2VjE");
  });

  test("examples and references aren't values", () => {
    expect(
      readPaste(`AWS_ACCESS_KEY_ID=<your key>
AWS_SECRET_ACCESS_KEY=\${{Bucket.SECRET_ACCESS_KEY}}
BUCKET=your-bucket
REGION=`),
    ).toEqual({});
  });

  test("anything else is nothing", () => {
    for (const text of [
      "",
      "hello there",
      "SELECT * FROM flows",
      "DATABASE_URL=postgres://a:b@c/d",
    ])
      expect(readPaste(text)).toEqual({});
  });

  test("a long paste is read quickly", () => {
    const began = performance.now();
    readPaste("a b: c_".repeat(20_000));
    readPaste("a ".repeat(50_000));
    readPaste("a".repeat(100_000));
    expect(performance.now() - began).toBeLessThan(1000);
  });
});
