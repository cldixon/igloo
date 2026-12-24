import { error } from "@sveltejs/kit";
import { ApiError, explain } from "./errors.ts";

/** A page's data, or the error page: "Not found" for a 404, and what the server said for the rest. */
export async function orErrorPage<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (e) {
    const { message, hint } = explain(e);
    error(e instanceof ApiError ? e.status : 503, [message, hint].filter(Boolean).join(" "));
  }
}
