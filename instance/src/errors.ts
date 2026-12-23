import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * A refusal to show the caller, on the tool API and the console API alike.
 * The gate has no such thing: all its refusals look the same.
 */
export class ApiError extends Error {
  override readonly name = "ApiError";
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    /** More fields for the answer. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }

  body() {
    return { error: this.code, message: this.message, ...this.details };
  }
}

export const notFound = (what: string) => new ApiError(404, "NotFound", `There is no ${what}`);
export const invalid = (message: string) => new ApiError(400, "InvalidRequest", message);
