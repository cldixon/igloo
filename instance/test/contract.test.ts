/** The JSON in spec/fixtures/api, against the request schemas and against what the server really says. */
import { completeUpload, requestUploads } from "@igloo/api";
import { startS3Server, type TestBucket, type TestS3Server } from "@igloo/storage/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { flowsParquet } from "./sample.ts";
import {
  addDataset,
  Caller,
  connect,
  shape,
  signIn,
  startInstance,
  tokenFor,
  type TestInstance,
} from "./support.ts";

const FIXTURES = join(import.meta.dir, "../../spec/fixtures/api");
const fixture = (name: string) => Bun.file(join(FIXTURES, `${name}.json`)).json();

let s3: TestS3Server;
let bucket: TestBucket;
let inst: TestInstance;
let owner: Caller;
let anyone: Caller;

beforeAll(async () => {
  s3 = await startS3Server();
  bucket = await s3.createBucket();
  await bucket.put({
    "flows/2026/may.parquet": flowsParquet(100),
    "flows/README.md": "# Flows",
    "flows/gauges.csv": "site,flow\na,1.5\nb,\n",
    "old/x.csv": "a",
    "readme.md": "x",
    "data.csv": "a",
    "zz.txt": "x",
  });
  inst = await startInstance();
  owner = await signIn(inst.url);
  anyone = new Caller(inst.url);
  await connect(owner, bucket);
  await owner.api("PATCH", "/", { name: "Maya's data", description: "Rivers, mostly." });
  await addDataset(owner, {
    slug: "flows",
    prefix: "flows/",
    title: "River flows",
    description: "Daily flow at two gauges.",
    license: "CC-BY-4.0",
    tags: ["water"],
    public: true,
  });
  await addDataset(owner, { slug: "drafts", prefix: "old/" });
  await inst.instance.db
    .prepare("UPDATE datasets SET problem = ? WHERE slug = 'drafts'")
    .bind(JSON.stringify({ code: "BadSecret", message: "x", hint: "y" }))
    .run();
});
afterAll(async () => {
  await inst?.remove();
  await s3?.stop();
});

const answers: Record<string, () => Promise<unknown>> = {
  "instance.anyone": () => anyone.get("/"),
  "instance.token": async () => {
    await owner.api("PATCH", "/", { description: null });
    return (await tokenFor(owner, "admin")).get("/");
  },
  dataset: () => anyone.get("/datasets/flows"),
  datasets: () => owner.get("/datasets"),
  files: async () => anyone.get("/datasets/flows/files?limit=2"),
  "files.folder": () => anyone.get("/datasets/flows/files?folder="),
  preview: async () => {
    // Short enough to be read whole, so it knows its row count, which the example leaves out.
    const { rowCount, ...rest } = await anyone.get("/datasets/flows/preview?path=gauges.csv");
    expect(rowCount).toBe(2);
    return rest;
  },
  "preview.parquet": async () => {
    const answer = await anyone.get("/datasets/flows/preview?path=2026/may.parquet&rows=1");
    return { ...answer, rows: [answer.rows[0].slice(0, 2)] };
  },
  buckets: () => owner.get("/buckets"),
  "check.pass": () => owner.post("/buckets/main/check"),
  "check.fail": () =>
    owner.post("/buckets/check", {
      provider: "other",
      endpoint: bucket.connection.endpoint,
      bucket: "typo",
      accessKeyId: bucket.connection.accessKeyId,
      secretAccessKey: bucket.connection.secretAccessKey,
    }),
  objects: () => owner.get("/buckets/main/objects?limit=4"),
  suggestions: () => owner.get("/buckets/main/suggestions"),
  "share.created": () => owner.post("/datasets/flows/shares", { name: "For Sam" }),
  shares: async () => {
    const path = "gauges.csv";
    const { url } = await owner.post("/datasets/flows/shares", { name: "For Sam", path });
    await anyone.get(`/shares/${url.split("/").pop()}`);
    return owner.get("/datasets/flows/shares");
  },
  device: () => anyone.post("/auth/device", { client: "igloo on maya-laptop" }),
  "device.pending": async () => {
    const { deviceCode } = await anyone.post("/auth/device", { client: "x" });
    return anyone.post("/auth/device/token", { deviceCode });
  },
  "device.token": async () => {
    const { deviceCode, userCode } = await anyone.post("/auth/device", { client: "x" });
    await owner.api("POST", "/auth/device/answer", { code: userCode, allow: true });
    return anyone.post("/auth/device/token", { deviceCode });
  },
  uploads: async () => {
    await owner.api("PATCH", "/buckets/main", { access: "write" });
    const request = await fixture("uploads.request");
    const answer = await owner.post("/datasets/flows/uploads", request);
    await owner.api("PATCH", "/buckets/main", { access: "read" });
    return answer;
  },
  error: async () => {
    const reader = await tokenFor(owner, "read");
    return (await reader.api("PATCH", "/datasets/flows", { title: "x" })).body;
  },
};
/** Keys an example has that the server's answer here happens not to need, or the other way round. */
const OPTIONAL = [/\.source\./, /\.writable:/, /\.dataset:/, /\.format:/, /\.problem\./];

test.each(Object.keys(answers))("%s", async (name) => {
  const [real, example] = [await answers[name]!(), await fixture(name)].map((value) =>
    [...new Set(shape(value))].sort(),
  );
  const differ = [
    ...real!.filter((line) => !example!.includes(line)),
    ...example!.filter((line) => !real!.includes(line)),
  ].filter((line) => !OPTIONAL.some((pattern) => pattern.test(line)));
  expect(differ).toEqual([]);
});

test("the examples of requests are valid ones", async () => {
  expect(await fixture("uploads.request")).toEqual(
    requestUploads.parse(await fixture("uploads.request")),
  );
  completeUpload.parse(await fixture("uploads.complete.request"));
});

test("every example is checked here", () => {
  const names = readdirSync(FIXTURES).map((file) => file.replace(".json", ""));
  const requests = ["uploads.request", "uploads.complete.request"];
  // The least a dataset can have is what "drafts" shows in the list.
  expect(names.sort()).toEqual([...Object.keys(answers), ...requests, "dataset.minimal"].sort());
});
