import type { ApiErrorBody } from "@igloo/api";

/** A request the server refused. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody,
  ) {
    super(body.message);
  }
  get code() {
    return this.body.error;
  }
}

/** Any failure as a sentence for a person, and what to do about it. */
export function explain(error: unknown): { message: string; hint?: string } {
  if (error instanceof ApiError) return { message: error.message, hint: error.body.hint };
  // fetch rejects with a TypeError when there was no answer at all.
  if (error instanceof TypeError) {
    return {
      message: "The server didn't answer.",
      hint: "Check your internet connection, and that this instance is running.",
    };
  }
  return { message: error instanceof Error ? error.message : String(error) };
}
