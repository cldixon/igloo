import { connection } from "@igloo/api";
import { expect, test } from "bun:test";
import { readPaste } from "./paste.ts";
import {
  GENERIC,
  PROVIDERS,
  choose,
  describeFound,
  emptyForm,
  problems,
  provider,
  readOnlyPolicy,
  tidy,
  toConnection,
  toForm,
} from "./providers.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const key = { accessKeyId: "id", secretAccessKey: "secret" };

test("every provider's form makes a connection the API takes", () => {
  for (const p of PROVIDERS) {
    const form = {
      ...emptyForm(),
      ...key,
      account: ACCOUNT,
      region: "nyc3",
      endpoint: p.endpoint ?? "https://s3.example.com",
    };
    expect(problems(p, form)).toEqual({});
    const made = connection.parse(toConnection(p, form));
    expect(made).toMatchObject({ provider: p.id, access: "read", prefix: "" });
    expect(made.endpoint === undefined).toBe(p.id === "s3");
  }
});

test("a pasted R2 address becomes an account, and the same address again", () => {
  const found = readPaste(`https://${ACCOUNT}.eu.r2.cloudflarestorage.com/data-repo`);
  const form = { ...emptyForm(), ...key, ...toForm(found) };
  expect(form).toMatchObject({ account: ACCOUNT, jurisdiction: "eu", bucket: "data-repo" });
  expect(toConnection(provider("r2"), form)).toEqual({
    provider: "r2",
    endpoint: `https://${ACCOUNT}.eu.r2.cloudflarestorage.com`,
    region: "auto",
    bucket: "data-repo",
    access: "read",
    ...key,
  });
});

test("a whole address typed into one field is taken apart", () => {
  expect(
    tidy({ ...emptyForm(), account: `https://${ACCOUNT}.r2.cloudflarestorage.com/x` }),
  ).toMatchObject({ account: ACCOUNT, bucket: "x" });
  expect(tidy({ ...emptyForm(), endpoint: "nas.local:9000/data" })).toMatchObject({
    endpoint: "http://nas.local:9000",
    bucket: "data",
  });
  expect(tidy({ ...emptyForm(), bucket: "s3://my-data/raw/" })).toMatchObject({
    bucket: "my-data",
    prefix: "raw/",
  });
  // A bucket's own name may have dots.
  expect(tidy({ ...emptyForm(), bucket: "my.data" }).bucket).toBe("my.data");
});

test("Backblaze's region comes from its endpoint", () => {
  const made = toConnection(provider("b2"), {
    ...emptyForm(),
    ...key,
    endpoint: "s3.us-west-004.backblazeb2.com",
  });
  expect(made).toMatchObject({
    endpoint: "https://s3.us-west-004.backblazeb2.com",
    region: "us-west-004",
  });
});

test("what is missing is said by field", () => {
  expect(Object.keys(problems(provider("r2"), { ...emptyForm(), account: "abc" }))).toEqual([
    "account",
    "accessKeyId",
    "secretAccessKey",
  ]);
  expect(problems(provider("s3"), { ...emptyForm(), ...key })).toEqual({});
});

test("the policy only reads one bucket", () => {
  const policy = JSON.parse(readOnlyPolicy("my-data"));
  expect(policy.Statement.map((s: { Resource: string }) => s.Resource)).toEqual([
    "arn:aws:s3:::my-data",
    "arn:aws:s3:::my-data/*",
  ]);
  expect(JSON.stringify(policy)).not.toMatch(/Put|Delete|\*"\]/);
});

test("a paste switches the provider only when it is sure", () => {
  expect(choose(null, { provider: "s3" })).toBe("s3");
  expect(choose("s3", { bucket: "x" })).toBe("s3");
  expect(choose("railway", { provider: "tigris", accessKeyId: "tid_x" })).toBe("railway");
  expect(choose("s3", { provider: "r2", accessKeyId: "x" })).toBe("r2");
  expect(choose("minio", { provider: "other", endpoint: "https://s3.example.com" })).toBe("minio");
  expect(choose("r2", { provider: "other", endpoint: "https://s3.example.com" })).toBe("other");
});

test("what a paste filled in, in words", () => {
  expect(describeFound({})).toBe("");
  expect(describeFound({ bucket: "x" })).toBe("the bucket");
  expect(
    describeFound({ accessKeyId: "a", secretAccessKey: "b", region: "auto", bucket: "c" }),
  ).toBe("the key, its secret and the bucket");
});

test("the generic form stays, whatever is pasted, and knows whose address it is", () => {
  const made = (text: string) => {
    const found = readPaste(`${text}\nAWS_ACCESS_KEY_ID=id\nAWS_SECRET_ACCESS_KEY=secret`);
    expect(choose(GENERIC, found)).toBe(GENERIC);
    const form = { ...emptyForm(), ...toForm(found, GENERIC) };
    expect(problems(provider(GENERIC), form)).toEqual({});
    return toConnection(provider(GENERIC), form);
  };
  const r2 = `https://${ACCOUNT}.r2.cloudflarestorage.com`;
  expect(made(`${r2}/data-repo`)).toMatchObject({
    provider: "r2",
    endpoint: r2,
    bucket: "data-repo",
  });
  expect(made("https://my-data.s3.eu-west-1.amazonaws.com")).toMatchObject({
    provider: "s3",
    endpoint: "https://s3.eu-west-1.amazonaws.com",
    region: "eu-west-1",
    bucket: "my-data",
  });
  expect(made("S3_ENDPOINT=https://s3.example.com")).toMatchObject({
    provider: "other",
    endpoint: "https://s3.example.com",
  });
  const typed = { ...emptyForm(), ...key, endpoint: `${ACCOUNT}.r2.cloudflarestorage.com/x` };
  expect(tidy(typed, GENERIC)).toMatchObject({ endpoint: r2, bucket: "x", account: "" });
});
