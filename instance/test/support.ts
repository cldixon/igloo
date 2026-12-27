/** Runs the real server for tests, and plays the owner's browser and other callers against it. */
import type { ApiErrorBody, Bucket, CreatedToken, Dataset } from "@igloo/api";
import type { TestBucket } from "@igloo/storage/testing";
import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RunningServer } from "../src/server.ts";
import type { Env } from "../src/settings.ts";

export const PASSWORD = "a password for tests";

export type TestInstance = RunningServer & {
  dataDir: string;
  /** Stop, and start again on the same data. */
  restart(change?: Env): Promise<TestInstance>;
  /** Stop, and delete the data. */
  remove(): Promise<void>;
};

export async function startInstance(env: Env = {}, web?: string): Promise<TestInstance> {
  const dataDir = await mkdtemp(join(tmpdir(), "igloo-test-"));
  const start = async (settings: Env): Promise<TestInstance> => {
    const server = await startServer(settings, web ?? join(import.meta.dir, "web"));
    return {
      ...server,
      dataDir,
      restart: async (change = {}) => {
        await server.stop();
        return start({ ...settings, ...change });
      },
      remove: async () => {
        await server.stop();
        await rm(dataDir, { recursive: true, force: true });
      },
    };
  };
  return start({ PORT: "0", IGLOO_DATA_DIR: dataDir, IGLOO_PASSWORD: PASSWORD, ...env });
}

export type Answer<T = any> = { status: number; headers: Headers; body: T };

/** Someone with a cookie jar, a token, or nothing. */
export class Caller {
  cookie = "";
  constructor(
    readonly url: string,
    readonly token?: string,
  ) {}

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(this.url + path, {
      redirect: "manual",
      ...init,
      headers: {
        ...(this.token && { authorization: `Bearer ${this.token}` }),
        ...(this.cookie && { cookie: this.cookie }),
        ...(this.cookie && init.method && { origin: this.url }),
        ...(init.headers as Record<string, string>),
      },
    });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      this.cookie = pair!.endsWith("=") ? "" : pair!;
    }
    return res;
  }

  async api<T = any>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Answer<T>> {
    const res = await this.fetch(`/api/v1${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
  }
  /** An answer that has to be a good one. */
  async get<T = any>(path: string): Promise<T> {
    return good(await this.api<T>("GET", path));
  }
  async post<T = any>(path: string, body: unknown = {}): Promise<T> {
    return good(await this.api<T>("POST", path, body));
  }
}

function good<T>({ status, body }: Answer<T>): T {
  if (status >= 400) throw new Error(`${status} ${JSON.stringify(body)}`);
  return body;
}

/** "404 NotFound". Every refusal is a sentence with a full stop. */
export async function refusal(answer: Promise<Answer>): Promise<string> {
  const { status, body } = await answer;
  if (status < 400) return `${status}`;
  const error = body as ApiErrorBody;
  expect(error.message).toMatch(/[.:!?]?$/);
  return `${status} ${error.error}`;
}

export async function signIn(url: string, password = PASSWORD): Promise<Caller> {
  const owner = new Caller(url);
  await owner.post("/auth/login", { password });
  return owner;
}

export async function tokenFor(owner: Caller, scope: string, datasets?: string[]) {
  const { secret } = await owner.post<CreatedToken>("/tokens", {
    name: `${scope} test`,
    scope,
    datasets,
  });
  return new Caller(owner.url, secret);
}

/** Connect a test bucket as "main". */
export const connect = (owner: Caller, { connection }: TestBucket, more: object = {}) =>
  owner.post<Bucket>("/buckets", {
    name: "main",
    provider: "other",
    endpoint: connection.endpoint,
    region: connection.region,
    bucket: connection.bucket,
    accessKeyId: connection.accessKeyId,
    secretAccessKey: connection.secretAccessKey,
    ...more,
  });

/** Add a dataset and wait until its files are counted. */
export async function addDataset(owner: Caller, input: object): Promise<Dataset> {
  const { slug } = await owner.post<Dataset>("/datasets", { bucket: "main", ...input });
  return owner.post<Dataset>(`/datasets/${slug}/refresh`);
}

/** Every path of keys in a JSON value, to compare shapes. */
export function shape(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((v) => shape(v, `${at}[]`)))];
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, v]) => shape(v, `${at}.${key}`));
  }
  return [`${at}: ${typeof value}`];
}
