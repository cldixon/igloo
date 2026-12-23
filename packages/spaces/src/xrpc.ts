/**
 * How this package talks to a PDS.
 *
 * Calls to the signed-in account's own PDS go through a `PdsCall` that the
 * caller supplies, so any kind of session works. Calls to someone else's PDS
 * are plain requests.
 */

export type XrpcParams = { query?: Record<string, string>; body?: unknown };

/**
 * Call my own PDS, signed in. With a `body` it is a POST, otherwise a GET.
 *
 * It must resolve to the parsed JSON answer, and to anything at all when the
 * answer is empty (several Space methods return no body). When the PDS refuses,
 * it must reject with an error whose `error` property is the XRPC error name.
 * `pdsCall` below makes one from an OAuth session's `fetchHandler`.
 */
export type PdsCall = (method: string, params: XrpcParams) => Promise<unknown>;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type RequestOptions = { fetch?: FetchLike; timeoutMs?: number };

/** A call the PDS refused, or whose answer made no sense. */
export class SpacesError extends Error {
  /** The HTTP status, or 0 when the problem isn't an HTTP refusal. */
  readonly status: number;
  /** The XRPC error name, such as `SpaceNotFound`. */
  readonly error: string;

  constructor(status: number, error: string, message: string) {
    super(message);
    this.name = "SpacesError";
    this.status = status;
    this.error = error;
  }
}

/** The XRPC error name on an error from any `PdsCall`. */
export function errorName(error: unknown): string | undefined {
  const name = (error as { error?: unknown } | null | undefined)?.error;
  return typeof name === "string" ? name : undefined;
}

/**
 * Make a `PdsCall` from a function that sends a signed-in request to a path on
 * the account's PDS: an OAuth session's `fetchHandler`, or `passwordFetch`.
 */
export function pdsCall(
  fetchHandler: (path: string, init?: RequestInit) => Promise<Response>,
): PdsCall {
  return async (method, params) => {
    const { path, init } = xrpcRequest(method, params);
    return readAnswer(await fetchHandler(path, init), method);
  };
}

/** A fetch handler for a password session. OAuth sessions have their own. */
export function passwordFetch(pds: string, accessJwt: string, fetchFn: FetchLike = fetch) {
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${accessJwt}`);
    return fetchFn(new URL(path, pds), { ...init, headers });
  };
}

/** Call a PDS without signing in, or with headers that carry their own proof. */
export async function publicCall(
  pds: string,
  method: string,
  params: XrpcParams & { headers?: Record<string, string> },
  options: RequestOptions = {},
): Promise<{ body: unknown; headers: Headers }> {
  const { path, init } = xrpcRequest(method, params);
  const res = await (options.fetch ?? fetch)(new URL(path, pds), {
    ...init,
    headers: { ...(init.headers as Record<string, string>), ...params.headers },
    // What we send can be a token, which must not follow a redirect elsewhere.
    redirect: "manual",
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  return { body: await readAnswer(res, method), headers: res.headers };
}

function xrpcRequest(method: string, { query, body }: XrpcParams) {
  const search = query ? `?${new URLSearchParams(query)}` : "";
  const init: RequestInit =
    body === undefined
      ? { method: "GET", headers: { accept: "application/json" } }
      : {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify(body),
        };
  return { path: `/xrpc/${method}${search}`, init };
}

/** Space answers are records of at most 1 MB, or pages of them. */
const MAX_ANSWER_BYTES = 128 * 1024 * 1024;

async function readAnswer(res: Response, method: string): Promise<unknown> {
  const text = await readText(res, res.ok ? MAX_ANSWER_BYTES : 64 * 1024, method);
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    if (res.ok) throw new SpacesError(0, "InvalidResponse", `${method}: the answer is not JSON`);
  }
  if (res.ok) return body;
  const { error, message } = (body ?? {}) as { error?: unknown; message?: unknown };
  // The name ends up in logs and comparisons, so accept only something shaped like one.
  const name = typeof error === "string" && /^\w{1,64}$/.test(error) ? error : "Unknown";
  const detail = typeof message === "string" ? `: ${message.slice(0, 300)}` : "";
  throw new SpacesError(res.status, name, `${method} failed: HTTP ${res.status} ${name}${detail}`);
}

async function readText(res: Response, limit: number, method: string): Promise<string> {
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > limit) {
      throw new SpacesError(0, "InvalidResponse", `${method}: the answer is too large`);
    }
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
