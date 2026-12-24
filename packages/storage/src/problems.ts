/** Says in words what a provider's error means and what to do about it. */
import type { CheckStep, Problem, ProblemCode } from "@igloo/api";
import type { StorageError } from "./errors.ts";

export type Where = { endpoint?: string; region: string; bucket?: string };

const CODES: Record<string, ProblemCode> = {
  InvalidAccessKeyId: "BadKeyId",
  InvalidAccessKey: "BadKeyId",
  InvalidSecurity: "BadKeyId",
  InvalidToken: "BadKeyId",
  // R2's answer to a key it doesn't know.
  Unauthorized: "BadKeyId",
  SignatureDoesNotMatch: "BadSecret",
  RequestTimeTooSkewed: "ClockSkew",
  RequestExpired: "ClockSkew",
  NoSuchBucket: "NoSuchBucket",
  InvalidBucketName: "NoSuchBucket",
  PermanentRedirect: "WrongRegion",
  TemporaryRedirect: "WrongRegion",
  AuthorizationHeaderMalformed: "WrongRegion",
  InvalidRegionName: "WrongRegion",
  IllegalLocationConstraintException: "WrongRegion",
};

/** The network's own errors, and certificates that don't fit. Never an S3 code. */
const isNetwork = (code: string) =>
  /^E[A-Z_]+$|TLS|CERT|Timeout|^ConnectionRefused$|^FailedToOpenSocket$/i.test(code) ||
  /^(UNABLE_TO|DEPTH_ZERO|SELF_SIGNED|TypeError$)/.test(code);

/** `denied` is what a plain refusal means for the request that got it. */
export function problemCode(
  error: Pick<StorageError, "code" | "status">,
  denied: ProblemCode,
): ProblemCode {
  const known = Object.hasOwn(CODES, error.code) ? CODES[error.code] : undefined;
  if (known) return known;
  if (error.status === undefined) return isNetwork(error.code) ? "Unreachable" : "Other";
  if (error.status === 301 || error.status === 307) return "WrongRegion";
  if (error.status === 401) return "BadKeyId";
  return error.status === 403 ? denied : "Other";
}

export const STEP_OF: Record<ProblemCode, CheckStep> = {
  Unreachable: "reach",
  WrongEndpoint: "reach",
  BadKeyId: "key",
  BadSecret: "key",
  ClockSkew: "key",
  NoSuchBucket: "bucket",
  WrongRegion: "bucket",
  NoListPermission: "list",
  Other: "list",
  NoReadPermission: "read",
  NoWritePermission: "write",
};

export function problem(code: ProblemCode, where: Where, detail = ""): Problem {
  const host = !where.endpoint
    ? "Amazon S3"
    : URL.canParse(where.endpoint)
      ? new URL(where.endpoint).host
      : "the endpoint";
  const bucket = where.bucket ?? "the bucket";
  const say = (message: string, hint?: string): Problem => ({
    code,
    message,
    ...(hint && { hint }),
  });
  switch (code) {
    case "Unreachable":
      return unreachable(host, detail, say);
    case "WrongEndpoint":
      return say(
        `Something answered at ${host}, but it isn't S3 storage.`,
        "Check the endpoint. It is the provider's S3 address, not its website or a public link to the bucket.",
      );
    case "BadKeyId":
      return say(
        `${host} doesn't know this access key ID.`,
        "Copy the access key ID again. If it is right, the key was deleted or belongs to another account: make a new one.",
      );
    case "BadSecret":
      return say(
        "The access key ID is known, but the secret doesn't belong to it.",
        "Copy the secret access key again, all of it. Providers show it only once, so make a new key if it is lost.",
      );
    case "NoSuchBucket":
      return say(
        `There is no bucket called ${bucket}.`,
        "Check its name, and that the key is for the account the bucket is in.",
      );
    case "WrongRegion":
      return say(
        `The bucket ${bucket} isn't in the region ${where.region}.`,
        "Enter the region shown beside the bucket in the provider's settings.",
      );
    case "NoListPermission":
      return say(
        `The key works, but it may not list the files in ${bucket}.`,
        "Check that the key was made for this bucket, and allow it to list as well as read (s3:ListBucket on AWS, “Object Read only” on R2).",
      );
    case "NoReadPermission":
      return say(
        `The key can list the files in ${bucket}, but may not read them.`,
        "Allow it to read objects (s3:GetObject on AWS). If the files are encrypted with a key of your own, allow that key too.",
      );
    case "NoWritePermission":
      return say(
        `The key may not add files to ${bucket}.`,
        "Make a key that can write (s3:PutObject on AWS, “Object Read & Write” on R2), or keep the connection read-only.",
      );
    case "ClockSkew":
      return say(
        "The clock of the machine Igloo runs on is wrong, so the storage refuses its requests.",
        "Set the machine's time, or turn on its time sync, and check again.",
      );
    case "Other":
      return say(
        `${host} answered with an error${detail ? ` (${detail})` : ""}.`,
        "Try again in a minute. If it goes on, look at the provider's status page.",
      );
  }
}

function unreachable(
  host: string,
  detail: string,
  say: (message: string, hint: string) => Problem,
): Problem {
  if (/ENOTFOUND|EAI_AGAIN|FailedToOpenSocket/.test(detail)) {
    return say(`There is no server called ${host}.`, "Check the endpoint for a typing mistake.");
  }
  if (/timeout|ETIMEDOUT/i.test(detail)) {
    return say(
      `${host} took too long to answer.`,
      "Check the endpoint and its port, and that a firewall isn't in the way.",
    );
  }
  if (/CERT|TLS|SSL|SELF_SIGNED|DEPTH_ZERO|UNABLE_TO|EPROTO/i.test(detail)) {
    return say(
      `Couldn't make a secure connection to ${host}.`,
      "Check whether the address should start with http://, and that the server's certificate is valid.",
    );
  }
  if (/^(localhost|127\.|\[::1\])/.test(host)) {
    return say(
      `Nothing answers at ${host}.`,
      "In a container, localhost is the container itself. Use the storage's own name or address, such as http://minio:9000 or http://host.docker.internal:9000.",
    );
  }
  return say(
    `Couldn't connect to ${host}.`,
    "Check the endpoint and its port, and that the server is running.",
  );
}

/** Why a saved connection's files can't be reached, from the error of any request. */
export function problemOf(error: StorageError, where: Where): Problem {
  const code = problemCode(
    error,
    /^Storage (get|read|head|signGet) /.test(error.message)
      ? "NoReadPermission"
      : "NoListPermission",
  );
  return problem(code, where, error.code);
}
