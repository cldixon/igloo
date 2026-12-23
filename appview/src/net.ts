/**
 * The fetch used for everything a stranger can point at: DID documents,
 * handles and PDSes. It refuses addresses on this machine or a private
 * network, never follows redirects, and stops reading large answers.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { FetchLike } from "@igloo/platform";

export class RefusedAddressError extends Error {
  override readonly name = "RefusedAddressError";
}

/** Larger than any page of 100 records should be. */
export const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

export type SafeFetchOptions = {
  allowLoopback?: boolean;
  maxBytes?: number;
  /** Origins from the operator's own settings, allowed whatever they are. */
  trusted?: readonly string[];
  fetch?: FetchLike;
  resolve?: (hostname: string) => Promise<string[]>;
};

export function safeFetch(options: SafeFetchOptions = {}): FetchLike {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const resolve = options.resolve ?? resolveAddresses;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const trusted = new Set(options.trusted ?? []);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!options.allowLoopback && !trusted.has(url.origin)) await assertPublic(url, resolve);
    const response = await doFetch(input, { ...init, redirect: "manual" });
    return capped(response, maxBytes);
  };
}

async function assertPublic(url: URL, resolve: (hostname: string) => Promise<string[]>) {
  if (url.protocol !== "https:") throw new RefusedAddressError(`Refusing ${url.origin}: not https`);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (/(^|\.)(localhost|local|internal)$/i.test(host) || (!isIP(host) && !host.includes("."))) {
    throw new RefusedAddressError(`Refusing ${host}: not a public name`);
  }
  const addresses = isIP(host) ? [host] : await resolve(host);
  if (addresses.some(isPrivateAddress)) {
    throw new RefusedAddressError(`Refusing ${host}: not a public address`);
  }
}

/** Empty when the name doesn't resolve here; the fetch then fails, or a proxy resolves it. */
async function resolveAddresses(hostname: string): Promise<string[]> {
  try {
    return (await lookup(hostname, { all: true })).map((a) => a.address);
  } catch {
    return [];
  }
}

export function isPrivateAddress(address: string): boolean {
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i.exec(address);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  // Only global unicast (2000::/3) is public, minus the forms that embed an IPv4 address.
  const first = parseInt(address.split(":")[0] || "0", 16);
  if (first < 0x2000 || first > 0x3fff) return true;
  return first === 0x2002 || /^2001:0{0,4}:/i.test(address);
}

/** Read the body here, so a slow or endless answer is bounded wherever it is used. */
async function capped(response: Response, maxBytes: number): Promise<Response> {
  if (!response.body) return response;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(
        `The answer from ${new URL(response.url || "about:blank").host} is too large`,
      );
    }
    chunks.push(value);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  const body = [204, 205, 304].includes(response.status) ? null : new Blob(chunks as BlobPart[]);
  const copy = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  Object.defineProperty(copy, "url", { value: response.url });
  return copy;
}
