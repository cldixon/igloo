import type { ApiErrorBody, CheckResult, ErrorCode } from "@igloo/api";

/** A refusal, in words for the caller. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly more: { hint?: string; check?: CheckResult; retryAfter?: number } = {},
  ) {
    super(message);
  }

  response(): Response {
    const { retryAfter, ...details } = this.more;
    const body: ApiErrorBody = { error: this.code, message: this.message, ...details };
    return Response.json(body, {
      status: this.status,
      headers: {
        "cache-control": "no-store",
        ...(retryAfter && { "retry-after": String(retryAfter) }),
        ...(this.status === 401 && { "www-authenticate": 'Bearer realm="igloo"' }),
      },
    });
  }
}

/** One answer for what isn't there and for what the caller may not know about. */
export const notFound = () => new ApiError(404, "NotFound", "There is nothing here.");
export const invalid = (message: string, hint?: string) =>
  new ApiError(400, "InvalidRequest", message, hint ? { hint } : {});
export const tooMany = (seconds: number) =>
  new ApiError(429, "RateLimited", "Too many tries.", {
    hint: `Wait ${seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`} and try again.`,
    retryAfter: seconds,
  });
