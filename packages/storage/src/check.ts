/**
 * Tries a connection step by step: reach the service, accept the key, find the
 * bucket, list, read, and for a writable one write. It works out the region
 * and the address style itself where it can, and says the rest in words. On a
 * `read` connection it only ever sends GETs.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { CHECK_STEPS, type CheckResult, type CheckStep, type Problem } from "@igloo/api";
import { isPrivateHost } from "@igloo/platform";
import { s3Client, type RawAnswer } from "./client.ts";
import type { Connection } from "./connection.ts";
import { StorageError, toStorageError } from "./errors.ts";
import { CHECK_FOLDER, isFile } from "./keys.ts";
import { locate, type Place } from "./locate.ts";
import { problem, problemCode, STEP_OF } from "./problems.ts";

export type CheckInput = Place & {
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  access: "read" | "write";
  /** Settles the address style instead of trying both. */
  pathStyle?: boolean;
};

export type Checked = {
  result: CheckResult;
  /** When everything passed: what to save and open. */
  connection?: Connection;
};

const STEP_MS = 8_000;
const TOTAL_MS = 30_000;

type Target = Omit<Connection, "bucket"> & { bucket?: string };
type Answer<T> = { ok: true; value: T } | { ok: false; problem: Problem };
type Send = <T>(
  target: Target,
  run: (client: S3Client) => Promise<T>,
  options?: { root?: string; denied?: Problem["code"] },
) => Promise<Answer<T>>;

export async function checkConnection(input: CheckInput): Promise<Checked> {
  const wanted: CheckStep[] = CHECK_STEPS.filter((s) => s !== "write" || input.access === "write");
  const located = locate(input);
  if ("code" in located) {
    return {
      result: {
        ok: false,
        steps: stepsUntil(wanted, "reach", located),
        use: { region: input.region || "auto", delivery: "redirect" },
      },
    };
  }

  const { prefix, access, accessKeyId, secretAccessKey } = input;
  let target: Target = {
    ...located,
    prefix,
    access,
    accessKeyId,
    secretAccessKey,
    pathStyle: input.pathStyle ?? pathFirst(input, located),
  };
  const host = located.endpoint && new URL(located.endpoint).hostname;
  const delivery = host && isPrivateHost(host) ? "stream" : "redirect";
  const done = (steps: CheckResult["steps"], more: Partial<CheckResult> = {}): Checked => {
    const ok = steps.every((step) => step.status !== "fail");
    const { bucket, ...rest } = target;
    return {
      result: {
        ok,
        steps,
        use: {
          ...(target.endpoint && { endpoint: target.endpoint }),
          region: target.region,
          delivery,
          ...(bucket && bucket !== input.bucket?.trim() && { bucket }),
        },
        ...more,
      },
      ...(ok && bucket && { connection: { ...rest, bucket } }),
    };
  };
  const send = sender(Date.now() + TOTAL_MS);

  if (!target.bucket) {
    const names = await settleRegion(target, (t) => listBuckets(send, t));
    target = names.target;
    if (!names.answer.ok && names.answer.problem.code !== "NoListPermission") {
      return done(stepsUntil(wanted, STEP_OF[names.answer.problem.code], names.answer.problem));
    }
    const buckets = names.answer.ok ? names.answer.value : undefined;
    const choose: Problem = {
      code: "NoSuchBucket",
      message: buckets?.length === 0 ? "This account has no buckets yet." : "No bucket was named.",
      hint: buckets?.length
        ? "Choose one of the buckets this key can see."
        : buckets
          ? "Make one with the provider first."
          : "This key may not list buckets, so enter the bucket's name.",
    };
    return done(stepsUntil(wanted, "bucket", choose), buckets?.length ? { buckets } : {});
  }

  const listed = await settleStyle(input, target, (t) => listFiles(send, t));
  target = listed.target;
  if (!listed.answer.ok) {
    const { problem } = listed.answer;
    const steps = stepsUntil(wanted, STEP_OF[problem.code], problem);
    if (problem.code !== "NoSuchBucket" && problem.code !== "NoListPermission") return done(steps);
    // Perhaps the name is mistyped. A key that can see the real one can offer it.
    const { bucket: _, ...account } = target;
    const names = await settleRegion(account, (t) => listBuckets(send, t));
    const buckets = names.answer.ok
      ? names.answer.value.filter((name) => name !== target.bucket)
      : [];
    if (buckets.length === 0) return done(steps);
    if (problem.code === "NoSuchBucket")
      problem.hint = "Choose one of the buckets this key can see.";
    return done(steps, { buckets });
  }

  const steps: CheckResult["steps"] = wanted.map((step) => ({ step, status: "pass" }));
  const set = (step: CheckStep, status: "fail" | "skip", problem?: Problem) =>
    (steps[wanted.indexOf(step)] = { step, status, ...(problem && { problem }) });

  if (listed.answer.value === null) {
    set("read", "skip");
  } else {
    const read = await readByte(send, target, listed.answer.value);
    if (!read.ok) {
      set("read", "fail", read.problem);
      if (access === "write") set("write", "skip");
      return done(steps);
    }
  }
  if (access === "write") {
    const written = await writeAndRemove(send, target);
    if (!written.ok) set("write", "fail", written.problem);
  }
  return done(steps);
}

const stepsUntil = (steps: CheckStep[], failed: CheckStep, problem: Problem) =>
  steps.map((step, i): CheckResult["steps"][number] => {
    const at = steps.indexOf(failed);
    return i < at
      ? { step, status: "pass" }
      : i === at
        ? { step, status: "fail", problem }
        : { step, status: "skip" };
  });

// --- Requests -----------------------------------------------------------------

const listBuckets = (send: Send, target: Target) =>
  send(
    target,
    async (client) => {
      const { Buckets } = await client.send(new ListBucketsCommand({}));
      return (Buckets ?? []).flatMap((b) => b.Name ?? []).slice(0, 1000);
    },
    { root: "ListAllMyBucketsResult" },
  );

/** The key of a file that can be read now, or null when there is none. */
const listFiles = (send: Send, target: Target) =>
  send(
    target,
    async (client) => {
      const { Contents } = await client.send(
        new ListObjectsV2Command({ Bucket: target.bucket, Prefix: target.prefix, MaxKeys: 1000 }),
      );
      const file = (Contents ?? []).find(
        (o) =>
          o.Size &&
          isFile(o.Key?.slice(target.prefix.length) ?? "") &&
          !/GLACIER$|DEEP_ARCHIVE/.test(o.StorageClass ?? ""),
      );
      return file?.Key ?? null;
    },
    { root: "ListBucketResult" },
  );

const readByte = (send: Send, target: Target, key: string) =>
  send(
    target,
    async (client) => {
      await client.send(
        new GetObjectCommand({ Bucket: target.bucket, Key: key, Range: "bytes=0-0" }),
      );
    },
    { denied: "NoReadPermission" },
  );

/** Always the same name, so a key that can write but not delete leaves one empty file, once. */
async function writeAndRemove(send: Send, target: Target): Promise<Answer<void>> {
  const object = { Bucket: target.bucket, Key: `${target.prefix}${CHECK_FOLDER}write-test` };
  const written = await send(
    target,
    async (client) => void (await client.send(new PutObjectCommand({ ...object, Body: "" }))),
    { denied: "NoWritePermission" },
  );
  if (!written.ok) return written;
  await send(target, async (client) => {
    await client.send(new DeleteObjectCommand(object));
  });
  return written;
}

/** Runs one request and turns its failure into a Problem. */
function sender(deadline: number): Send {
  return async (target, run, { root, denied = "NoListPermission" } = {}) => {
    let raw: RawAnswer | undefined;
    const client = s3Client(target, {
      timeoutMs: () => Math.max(1, Math.min(STEP_MS, deadline - Date.now())),
      onAnswer: (answer) => (raw = answer),
    });
    const fail = (code: Problem["code"], detail?: string) => ({
      ok: false as const,
      problem: problem(code, target, detail),
    });
    try {
      const value = await run(client);
      // Web servers answer 200 to anything, and one that doesn't know the bucket
      // is in the host name lists the account's buckets instead of the files.
      if (root && !raw?.text.includes(`<${root}`)) return fail("WrongEndpoint");
      return { ok: true, value };
    } catch (error) {
      const e = toStorageError("check", "", error);
      if (raw && !(error instanceof StorageError)) {
        const region = regionFrom(raw, target.region);
        if (region) return { ...fail("WrongRegion"), region } as Answer<never>;
        if (isLongKeyId(raw.text)) return fail("BadKeyId");
        if (!raw.text.includes("<Error") && raw.status !== 403 && raw.status < 500) {
          return fail("WrongEndpoint");
        }
        return fail(problemCode({ code: e.code, status: raw.status }, denied), e.code);
      }
      return fail(problemCode(e, denied), e.code);
    } finally {
      client.destroy();
    }
  };
}

/** R2 calls a key ID of the wrong length an InvalidArgument. */
const isLongKeyId = (xml: string) =>
  /<Message>[^<]*(?:access key has length|Malformed Access Key Id)/i.test(xml);

/** The region the provider says it should have been, if it says. */
function regionFrom({ status, headers, text }: RawAnswer, tried: string): string | undefined {
  if (status < 300) return undefined;
  const said =
    headers.get("x-amz-bucket-region") ??
    /<Region>([a-z0-9-]{2,40})<\/Region>/i.exec(text)?.[1] ??
    /expecting (?:'|&#39;|&apos;|&quot;|")([a-z0-9-]{2,40})/i.exec(text)?.[1] ??
    /<Endpoint>[^<]*s3[.-]([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws/i.exec(text)?.[1] ??
    // R2: "The region name 'x' is not valid. Must be one of: wnam, …, auto"
    (/InvalidRegionName/.test(text) && /\bauto\b/.test(text) ? "auto" : undefined);
  return said && said !== tried ? said : undefined;
}

// --- Working out the address --------------------------------------------------

type Settled<T> = { target: Target; answer: Answer<T> };

/** Ask again in the region the provider names. */
async function settleRegion<T>(
  target: Target,
  ask: (target: Target) => Promise<Answer<T>>,
): Promise<Settled<T>> {
  const tried = new Set([target.region]);
  for (;;) {
    const answer = await ask(target);
    if (answer.ok || answer.problem.code !== "WrongRegion") return { target, answer };
    const said = (answer as { region?: string }).region;
    const next = [said, target.endpoint && "us-east-1", target.endpoint && "auto"].find(
      (region) => region && !tried.has(region),
    );
    if (!next || tried.size >= 4) return { target, answer };
    tried.add(next);
    target = { ...target, region: next };
  }
}

/** Failures that a bucket's name in the wrong part of the address can cause. */
const STYLE_MATTERS = new Set<string>(["Unreachable", "WrongEndpoint", "NoSuchBucket"]);

/** Ask with the bucket in the host name or in the path, whichever works. */
async function settleStyle<T>(
  input: CheckInput,
  target: Target,
  ask: (target: Target) => Promise<Answer<T>>,
): Promise<Settled<T>> {
  const first = await settleRegion(target, ask);
  // AWS takes both, and a style from the settings is final.
  if (first.answer.ok || !target.endpoint || input.pathStyle !== undefined) return first;
  if (!STYLE_MATTERS.has(first.answer.problem.code)) return first;
  const second = await settleRegion({ ...target, pathStyle: !target.pathStyle }, ask);
  if (second.answer.ok) return second;
  // Neither works: tell the failure that got further.
  const reached = (s: Settled<T>) =>
    s.answer.ok ? 3 : ["Unreachable", "WrongEndpoint"].indexOf(s.answer.problem.code) + 1 || 3;
  return reached(second) > reached(first) ? second : first;
}

/** Which style to try first. Names with dots don't fit a wildcard certificate. */
const pathFirst = (
  { provider }: CheckInput,
  { endpoint, bucket }: { endpoint?: string; bucket?: string },
) =>
  !!bucket?.includes(".") ||
  (!!endpoint &&
    (provider === "minio" ||
      provider === "other" ||
      new URL(endpoint).pathname !== "/" ||
      isPrivateHost(new URL(endpoint).hostname)));
