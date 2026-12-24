/**
 * Storage failures. Messages are built only from the operation, the key and
 * the provider's error code. The provider's own message and the SDK's error
 * are dropped, not attached as a cause: S3 echoes signatures, access key IDs
 * and signed requests back in some of them, and these errors get logged.
 */
export class StorageError extends Error {
  override readonly name: string = "StorageError";
  constructor(
    message: string,
    /** The provider's error code, such as "SlowDown", or the network's, such as "ECONNREFUSED". */
    readonly code: string,
    /** The HTTP status, when there was a response. */
    readonly status?: number,
  ) {
    super(message);
  }
}

export class NotFoundError extends StorageError {
  override readonly name = "NotFoundError";
}

/** A write on a read-only connection. Refused here; nothing was sent. */
export class ReadOnlyError extends StorageError {
  override readonly name = "ReadOnlyError";
  constructor(operation: string) {
    super(`Storage ${operation} refused: this connection is read-only`, "ReadOnly");
  }
}

/** A key that isn't a plain relative path, and so could leave the connection's prefix. */
export class InvalidKeyError extends StorageError {
  override readonly name = "InvalidKeyError";
  constructor(reason: string) {
    super(`Invalid object key: ${reason}`, "InvalidKey");
  }
}

export function toStorageError(operation: string, key: string, error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  const e = (error ?? {}) as { name?: string; code?: string; $metadata?: Record<string, unknown> };
  const status = typeof e.$metadata?.httpStatusCode === "number" ? e.$metadata.httpStatusCode : 0;
  const names = status ? [e.name, e.code] : [e.code, e.name];
  const code = names.find((name) => isCode(name) && name !== "Error") ?? "Unknown";
  const message = `Storage ${operation} failed for ${JSON.stringify(key)}: ${code}${status ? ` (${status})` : ""}`;
  // A missing bucket is a broken connection, not a missing file.
  if (status === 404 && code !== "NoSuchBucket") return new NotFoundError(message, code, status);
  return new StorageError(message, code, status || undefined);
}

const isCode = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(value);
