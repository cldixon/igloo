import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CheckResult } from "@igloo/api";
import { checkConnection, type CheckInput } from "./index.ts";
import { locate } from "./locate.ts";
import { startS3Server, type TestBucket, type TestS3Server } from "./testing.ts";

let server: TestS3Server;
let files: TestBucket;
let good: CheckInput;

beforeAll(async () => {
  server = await startS3Server();
  files = await server.createBucket("files");
  await files.put({ "flows/a.csv": "a\n1\n" });
  good = {
    provider: "other",
    endpoint: server.endpoint,
    region: server.region,
    bucket: "files",
    prefix: "",
    accessKeyId: files.connection.accessKeyId,
    secretAccessKey: files.connection.secretAccessKey,
    access: "read",
  };
});
afterAll(() => server?.stop());

/** "reach key bucket!NoSuchBucket -list -read" */
const summary = ({ steps }: CheckResult) =>
  steps
    .map(({ step, status, problem }) =>
      status === "pass" ? step : status === "skip" ? `-${step}` : `${step}!${problem!.code}`,
    )
    .join(" ");
const check = async (change: Partial<CheckInput> = {}) => {
  const { result, connection } = await checkConnection({ ...good, ...change });
  // Whatever happened, no answer holds a key, and every failure says what to do.
  const text = JSON.stringify(result);
  expect(text).not.toContain({ ...good, ...change }.secretAccessKey);
  expect(text).not.toContain({ ...good, ...change }.accessKeyId);
  for (const { problem } of result.steps) if (problem) expect(problem.hint).toBeString();
  expect(result.ok).toBe(connection !== undefined);
  return { ...result, summary: summary(result), connection };
};

describe("against a real server", () => {
  test("a good read-only connection", async () => {
    const result = await check();
    expect(result.summary).toBe("reach key bucket list read");
    expect(result.use).toEqual({
      endpoint: server.endpoint,
      region: "us-east-1",
      delivery: "stream",
    });
    expect(result.connection).toMatchObject({ bucket: "files", pathStyle: true, access: "read" });
  });

  test("an empty folder skips reading", async () => {
    expect((await check({ prefix: "nothing/" })).summary).toBe("reach key bucket list -read");
  });

  test("the wrong half of the key is named", async () => {
    expect((await check({ accessKeyId: "nobody" })).summary).toBe(
      "reach key!BadKeyId -bucket -list -read",
    );
    expect((await check({ secretAccessKey: "wrong-secret" })).summary).toBe(
      "reach key!BadSecret -bucket -list -read",
    );
  });

  test("a mistyped or missing bucket offers the ones there are", async () => {
    const typo = await check({ bucket: "flies" });
    expect(typo.summary).toBe("reach key bucket!NoSuchBucket -list -read");
    expect(typo.buckets).toEqual(["files"]);
    const none = await check({ bucket: undefined });
    expect(none.summary).toBe("reach key bucket!NoSuchBucket -list -read");
    expect(none.buckets).toEqual(["files"]);
  });

  test("the region is corrected", async () => {
    const result = await check({ region: "eu-central-1" });
    expect(result.ok).toBe(true);
    expect(result.use.region).toBe("us-east-1");
  });

  test("an endpoint pasted with its bucket, slashes and no scheme", async () => {
    const result = await check({
      endpoint: `  ${server.endpoint.replace("http://", "")}/files//`,
      bucket: undefined,
    });
    expect(result.ok).toBe(true);
    expect(result.use).toMatchObject({ endpoint: server.endpoint, bucket: "files" });
  });

  test("a writable connection is tried, and nothing is left behind", async () => {
    const result = await check({ access: "write" });
    expect(result.summary).toBe("reach key bucket list read write");
    expect(await files.contents()).toHaveLength(1);
  });

  test("nothing there", async () => {
    const result = await check({ endpoint: "http://127.0.0.1:1" });
    expect(result.summary).toBe("reach!Unreachable -key -bucket -list -read");
    expect(result.steps[0]!.problem!.hint).toContain("container");
    const tls = await check({ endpoint: server.endpoint.replace("http:", "https:") });
    expect(tls.steps[0]!.problem!.hint).toContain("http://");
    const typo = await check({ endpoint: "http://nosuch.invalid:9000" });
    expect(typo.steps[0]!.problem!.message).toContain("no server called nosuch.invalid");
  });
});

/** A provider that answers the way the test says, and remembers what it was asked. */
async function provider(
  answer: (req: Request, url: URL) => Response | Promise<Response>,
  change: Partial<CheckInput> = {},
) {
  const asked: string[] = [];
  const fake = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      asked.push(`${req.method} ${url.pathname}`);
      return answer(req, url);
    },
  });
  try {
    const result = await check({ endpoint: `http://127.0.0.1:${fake.port}`, ...change });
    return { ...result, asked };
  } finally {
    await fake.stop(true);
  }
}
const refuse = (status: number, code: string, more = "", headers = {}) =>
  new Response(`<?xml version="1.0"?><Error><Code>${code}</Code>${more}</Error>`, {
    status,
    headers,
  });
const listing = (...keys: string[]) =>
  new Response(
    `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><Size>5</Size></Contents>`).join("")}</ListBucketResult>`,
  );

describe("what providers say", () => {
  test.each([
    ["R2, unknown key", 401, "Unauthorized", "", "key!BadKeyId"],
    [
      "R2, key of the wrong length",
      400,
      "InvalidArgument",
      "<Message>Credential access key has length 3, should be 32</Message>",
      "key!BadKeyId",
    ],
    ["a wrong clock", 403, "RequestTimeTooSkewed", "", "key!ClockSkew"],
    ["a refusal to list", 403, "AccessDenied", "", "list!NoListPermission"],
    ["trouble", 503, "SlowDown", "", "list!Other"],
  ])("%s", async (_, status, code, more, expected) => {
    expect((await provider(() => refuse(status, code, more))).summary).toContain(expected);
  });

  test("AWS names the region in a header, R2 wants auto", async () => {
    const signedFor = (req: Request) =>
      /Credential=[^/]+\/\d+\/([^/]+)/.exec(req.headers.get("authorization") ?? "")![1];
    const aws = await provider((req) =>
      signedFor(req) === "eu-west-1"
        ? listing()
        : refuse(301, "PermanentRedirect", "", { "x-amz-bucket-region": "eu-west-1" }),
    );
    expect([aws.ok, aws.use.region]).toEqual([true, "eu-west-1"]);
    const r2 = await provider((req) =>
      signedFor(req) === "auto"
        ? listing()
        : refuse(400, "InvalidRegionName", "<Message>Must be one of: wnam, auto</Message>"),
    );
    expect([r2.ok, r2.use.region]).toEqual([true, "auto"]);
    const lost = await provider(() => refuse(301, "PermanentRedirect"));
    expect(lost.summary).toBe("reach key bucket!WrongRegion -list -read");
  });

  test("a web page isn't storage, whatever its status", async () => {
    for (const status of [200, 404]) {
      const result = await provider(() => new Response("<html>Welcome</html>", { status }));
      expect(result.summary).toBe("reach!WrongEndpoint -key -bucket -list -read");
    }
  });

  test("a key that can list but not read", async () => {
    const result = await provider((_, url) =>
      url.searchParams.has("list-type") ? listing("a.csv") : refuse(403, "AccessDenied"),
    );
    expect(result.summary).toBe("reach key bucket list read!NoReadPermission");
  });

  test("a key that can read but not write", async () => {
    const result = await provider(
      (req, url) =>
        req.method !== "GET"
          ? refuse(403, "AccessDenied")
          : url.searchParams.has("list-type")
            ? listing()
            : refuse(404, "NoSuchKey"),
      { access: "write" },
    );
    expect(result.summary).toBe("reach key bucket list -read write!NoWritePermission");
  });

  test("a read-only check only ever sends GETs", async () => {
    const result = await provider((_, url) =>
      url.searchParams.has("list-type") ? listing("a.csv") : new Response("h", { status: 206 }),
    );
    expect(result.ok).toBe(true);
    expect(result.asked.every((line) => line.startsWith("GET "))).toBe(true);
  });

  test("the path style is found when the host name doesn't work", async () => {
    // Only the path names the bucket here; without it, this server lists buckets, as MinIO does.
    const result = await provider(
      (_, url) =>
        url.pathname.startsWith("/files")
          ? listing()
          : new Response("<ListAllMyBucketsResult></ListAllMyBucketsResult>"),
      { provider: "railway" },
    );
    expect(result.ok).toBe(true);
    expect(result.connection!.pathStyle).toBe(true);
  });
});

describe("locate", () => {
  const at = (endpoint: string | undefined, more = {}) =>
    locate({ provider: "other", endpoint, ...more });
  const r2 = "0123456789abcdef0123456789abcdef";

  test.each([
    ["https://s3.us-west-2.amazonaws.com/", { region: "us-west-2" }],
    ["https://my.files.s3.eu-west-1.amazonaws.com", { region: "eu-west-1", bucket: "my.files" }],
    ["s3://my-files/flows/", { region: "us-east-1", bucket: "my-files" }, "s3"],
    [
      `https://${r2}.r2.cloudflarestorage.com/data-repo/`,
      { endpoint: `https://${r2}.r2.cloudflarestorage.com`, region: "auto", bucket: "data-repo" },
      "r2",
    ],
    [r2, { endpoint: `https://${r2}.r2.cloudflarestorage.com`, region: "auto" }, "r2"],
    [
      `https://files.${r2}.eu.r2.cloudflarestorage.com`,
      { endpoint: `https://${r2}.eu.r2.cloudflarestorage.com`, region: "auto", bucket: "files" },
      "r2",
    ],
    [
      "s3.us-west-004.backblazeb2.com",
      { endpoint: "https://s3.us-west-004.backblazeb2.com", region: "us-west-004" },
    ],
    [
      "https://files.nyc3.digitaloceanspaces.com",
      { endpoint: "https://nyc3.digitaloceanspaces.com", region: "nyc3", bucket: "files" },
    ],
    ["minio:9000", { endpoint: "http://minio:9000", region: "us-east-1" }, "minio"],
    ["storage.example.com", { endpoint: "https://storage.example.com", region: "us-east-1" }],
    [
      "https://x.supabase.co/storage/v1/s3",
      { endpoint: "https://x.supabase.co/storage/v1/s3", region: "us-east-1" },
    ],
  ] as [string, object, string?][])("%s", (endpoint, expected, provider = "other") => {
    const { bucket, ...rest } = at(endpoint, { provider }) as { bucket?: string };
    expect({ ...rest, ...(bucket && { bucket }) }).toEqual(expected as never);
  });

  test("what isn't an S3 address says so", () => {
    for (const bad of ["https://pub-abc.r2.dev", "ftp://example.com", "https://", undefined]) {
      expect(at(bad)).toMatchObject({ code: "WrongEndpoint", hint: expect.any(String) });
    }
    expect(at("https://dash.cloudflare.com/abc")).toMatchObject({ code: "WrongEndpoint" });
  });

  test("a region is enough where addresses have one", () => {
    expect(at(undefined, { provider: "spaces", region: "nyc3" })).toMatchObject({
      endpoint: "https://nyc3.digitaloceanspaces.com",
    });
    expect(at(undefined, { provider: "s3" })).toMatchObject({ region: "us-east-1" });
    expect(at(undefined, { provider: "r2" })).toMatchObject({ code: "WrongEndpoint" });
  });
});
