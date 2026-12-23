/** Runs the real server for tests, and plays the owner's browser and CLI against it. */
import {
  blobKey,
  manifestKey,
  manifestSha256,
  serializeManifest,
  type ManifestFile,
  type ManifestRef,
} from "@igloo/lexicon";
import {
  nextVersionResponse,
  publishResponse,
  uploadsResponse,
  type PublishResponse,
} from "@igloo/lexicon/api";
import { approveSignIn, type TestAccount, type TestNetwork } from "@igloo/spaces/testing";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Overrides } from "../src/instance.ts";
import { startServer, type RunningServer } from "../src/server.ts";
import type { Env } from "../src/settings.ts";
import type { DatasetDetail, UploadInstruction } from "../src/shared/types.ts";

export const SETUP_CODE = "test-setup-code";

export type TestInstance = RunningServer & {
  dataDir: string;
  env: Env;
  /** Start again after stop(), with the same address and settings. */
  restart(change?: Env): Promise<TestInstance>;
  /** Stop, and delete the data directory. */
  remove(): Promise<void>;
};

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export async function startInstance(
  network: Pick<TestNetwork, "plcUrl" | "handleResolver">,
  env: Env,
  overrides?: Overrides,
): Promise<TestInstance> {
  const port = await freePort();
  const dataDir = await mkdtemp(join(tmpdir(), "igloo-instance-"));
  const all: Env = {
    PORT: String(port),
    IGLOO_PUBLIC_URL: `http://127.0.0.1:${port}`,
    IGLOO_SECRET: "a secret for tests that is long enough",
    IGLOO_SETUP_CODE: SETUP_CODE,
    IGLOO_DATA_DIR: dataDir,
    IGLOO_MAIN_SITE: "",
    IGLOO_PLC_URL: network.plcUrl,
    IGLOO_HANDLE_RESOLVER: network.handleResolver,
    ...env,
  };
  const start = async (settings: Env): Promise<TestInstance> => {
    const server = await startServer(settings, overrides);
    return {
      ...server,
      dataDir,
      env: settings,
      restart: (change = {}) => start({ ...settings, ...change }),
      remove: async () => {
        await server.stop();
        await rm(dataDir, { recursive: true, force: true });
      },
    };
  };
  return start(all);
}

/** A failed console or tool request. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    readonly body: { error: string; message: string },
  ) {
    super(`${status} ${body.error}: ${body.message}`);
  }
}

/** The error code a request was refused with. */
export async function refusal(request: Promise<unknown>): Promise<string> {
  try {
    await request;
  } catch (error) {
    if (error instanceof Refused) return `${error.status} ${error.body.error}`;
    throw error;
  }
  return "allowed";
}

async function answer<T>(res: Response): Promise<T> {
  const body = await res.json();
  if (!res.ok) throw new Refused(res.status, body as { error: string; message: string });
  return body as T;
}

/** A browser with the console open. */
export class Browser {
  private readonly cookies = new Map<string, string>();
  constructor(readonly url: string) {}

  get cookie() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  keepCookies(res: Response) {
    for (const cookie of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (value) this.cookies.set(name!, value);
      else this.cookies.delete(name!);
    }
  }

  async call<T = any>(
    method: string,
    path: string,
    body?: unknown,
    extra?: HeadersInit,
  ): Promise<T> {
    const res = await fetch(`${this.url}/api${path}`, {
      method,
      headers: {
        ...(extra as Record<string, string>),
        cookie: this.cookie,
        ...(method !== "GET" && { origin: this.url }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.keepCookies(res);
    return answer<T>(res);
  }
  get = <T = any>(path: string) => this.call<T>("GET", path);
  post = <T = any>(path: string, body: unknown = {}) => this.call<T>("POST", path, body);

  /** The whole OAuth sign-in. Returns where the person ends up. */
  async signIn(account: TestAccount, setupCode?: string): Promise<string> {
    const { url } = await this.post<{ url: string }>("/auth/login", {
      handle: account.handle,
      setupCode,
    });
    const callback = await approveSignIn(url, account);
    const res = await fetch(callback, { redirect: "manual", headers: { cookie: this.cookie } });
    this.keepCookies(res);
    return res.headers.get("location")!;
  }

  /** Upload files into a dataset's draft the way the pages do. */
  async upload(slug: string, files: Record<string, Uint8Array<ArrayBuffer> | string>) {
    const wanted = Object.entries(files).map(([path, data]) => ({
      path,
      data: typeof data === "string" ? new TextEncoder().encode(data) : data,
    }));
    const { uploads } = await this.post<{ uploads: UploadInstruction[] }>(
      `/datasets/${slug}/draft/uploads`,
      { files: wanted.map(({ path, data }) => ({ path, size: data.length })) },
    );
    for (const [i, { file, url, headers }] of uploads.entries()) {
      const put = await fetch(url!, { method: "PUT", headers, body: wanted[i]!.data });
      if (!put.ok) throw new Error(`Upload: ${put.status} ${await put.text()}`);
      await this.post(`/datasets/${slug}/draft/uploads/${file.id}/complete`);
    }
    return this.get<DatasetDetail>(`/datasets/${slug}`);
  }
}

/** A tool with a publishing token, doing what the CLI does. */
export class Tool {
  constructor(
    readonly url: string,
    readonly token: string,
  ) {}

  async call<T = any>(
    method: string,
    path: string,
    body?: unknown,
    extra?: HeadersInit,
  ): Promise<T> {
    const res = await fetch(`${this.url}/igloo/v1/${path}`, {
      method,
      headers: { ...(extra as Record<string, string>), authorization: `Bearer ${this.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return answer<T>(res);
  }

  async publish(
    owner: string,
    dataset: string,
    contents: Record<string, string>,
    { isPrivate = false, meta }: { isPrivate?: boolean; meta?: object } = {},
  ): Promise<PublishResponse & { manifest: ManifestRef; sent: string[] }> {
    const bytes = new Map<string, Uint8Array<ArrayBuffer>>();
    const files: ManifestFile[] = [];
    for (const [path, text] of Object.entries(contents)) {
      const data = new TextEncoder().encode(text);
      const sha256 = await manifestSha256(data);
      bytes.set(blobKey(sha256), data);
      files.push({ path, key: blobKey(sha256), size: data.length, sha256 });
    }
    const { version } = nextVersionResponse.parse(
      await this.call("GET", `next-version?dataset=${dataset}`),
    );
    const createdAt = new Date().toISOString();
    const manifest = serializeManifest({ igloo: 1, owner, dataset, version, createdAt, files });
    const ref = { sha256: await manifestSha256(manifest), size: manifest.length };
    bytes.set(manifestKey(ref.sha256), manifest);
    const sent: string[] = [];
    const { objects } = uploadsResponse.parse(
      await this.call("POST", "uploads", {
        dataset,
        objects: [
          ...files.map(({ sha256, size }) => ({ kind: "blob", sha256, size })),
          { kind: "manifest", ...ref },
        ],
      }),
    );
    for (const { key, exists, url, headers } of objects) {
      if (exists) continue;
      const put = await fetch(url!, { method: "PUT", headers, body: bytes.get(key)! });
      if (!put.ok) throw new Error(`Upload: ${put.status} ${await put.text()}`);
      sent.push(key);
    }
    const published = publishResponse.parse(
      await this.call("POST", "publish", { dataset, private: isPrivate, manifest: ref, meta }),
    );
    return { ...published, manifest: ref, sent };
  }
}

/** Ask an instance's gate for links. */
export const askGate = (url: string, body: object) =>
  fetch(`${url}/igloo/v1/links`, { method: "POST", body: JSON.stringify(body) });
