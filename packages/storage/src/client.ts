import { S3Client } from "@aws-sdk/client-s3";
import type { Connection } from "./connection.ts";

/** What a bucket answered, for telling one failure from another. */
export type RawAnswer = { status: number; headers: Headers; text: string };

type HttpRequest = {
  method: string;
  protocol: string;
  hostname: string;
  port?: number;
  path: string;
  query?: Record<string, string | string[] | null>;
  headers: Record<string, string>;
  body?: BodyInit;
};

/** `new S3Client`, over Bun's own fetch: it streams, cancels cleanly and says plainly what failed. */
export function s3Client(
  connection: Omit<Connection, "bucket" | "prefix" | "access">,
  {
    timeoutMs,
    onAnswer,
  }: { timeoutMs: number | (() => number); onAnswer?: (answer: RawAnswer) => void },
): S3Client {
  return new S3Client({
    region: connection.region,
    endpoint: connection.endpoint,
    forcePathStyle: connection.pathStyle,
    credentials: {
      accessKeyId: connection.accessKeyId,
      secretAccessKey: connection.secretAccessKey,
    },
    maxAttempts: onAnswer ? 1 : 2,
    // The SDK's newer default checksums break signed uploads (it signs the
    // checksum of an empty body) and some other providers.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // Failures are thrown; the SDK would also print some to the console.
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    requestHandler: {
      metadata: { handlerProtocol: "http/1.1" },
      async handle(request: HttpRequest) {
        const { host: _, "content-length": length, ...headers } = request.headers;
        const response = await fetch(address(request), {
          method: request.method,
          headers: length === undefined ? headers : { ...headers, "content-length": length },
          body: request.body,
          redirect: "manual",
          decompress: false,
          signal: AbortSignal.timeout(typeof timeoutMs === "number" ? timeoutMs : timeoutMs()),
        });
        const text = await textOf(response);
        onAnswer?.({ status: response.status, headers: response.headers, text });
        return {
          response: {
            statusCode: response.status,
            reason: response.statusText,
            headers: Object.fromEntries(response.headers),
            body: new Blob([text]).stream(),
          },
        };
      },
    } as never,
  });
}

/** Larger than any listing of 1000 keys. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export async function textOf(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new Error("The answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function address({ protocol, hostname, port, path, query }: HttpRequest): string {
  const encode = (text: string) =>
    encodeURIComponent(text).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const pairs = Object.entries(query ?? {})
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map((v) =>
        v === null ? encode(name) : `${encode(name)}=${encode(v)}`,
      ),
    );
  return `${protocol}//${hostname}${port ? `:${port}` : ""}${path}${pairs.length ? `?${pairs.join("&")}` : ""}`;
}
