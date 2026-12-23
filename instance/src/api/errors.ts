import { IdentityError, XrpcError } from "@igloo/platform";
import { SpacesError } from "@igloo/spaces";
import { InvalidKeyError, ReadOnlyError, StorageError } from "@igloo/storage";
import type { Context } from "hono";
import { ApiError } from "../errors.ts";
import { describe } from "../util.ts";

/** What a failure looks like to the tool and console APIs, which may be specific. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ReadOnlyError) {
    return new ApiError(409, "ReadOnly", "This instance only reads its bucket");
  }
  if (error instanceof InvalidKeyError) return new ApiError(400, "InvalidRequest", error.message);
  if (error instanceof StorageError) return new ApiError(502, "StorageFailed", error.message);
  if (error instanceof SpacesError) {
    return error.error === "SpacePolicyMismatch"
      ? new ApiError(409, "SpacePolicyMismatch", error.message)
      : new ApiError(502, "AccountServerFailed", error.message);
  }
  if (error instanceof IdentityError || error instanceof XrpcError) {
    return new ApiError(502, "AccountServerFailed", error.message);
  }
  console.error(`Unexpected error: ${describe(error)}`);
  if (error instanceof Error && error.stack) console.error(error.stack);
  return new ApiError(500, "Failed", "Something went wrong. The instance's log has the details.");
}

export function onError(error: unknown, c: Context): Response {
  const failure = toApiError(error);
  c.header("cache-control", "no-store");
  return c.json(failure.body(), failure.status);
}
