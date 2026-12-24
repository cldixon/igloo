/**
 * Links to one object in a Worker's own R2 bucket, for whoever has no key to it.
 * The binding can't sign S3 links, so the Worker signs its own and serves them
 * itself (r2-links.ts). A link allows one operation on one key, with every
 * detail that matters covered by the signature, until it expires.
 */

export const LINKS_PATH = "/igloo/v1/objects/";

/** What a link allows. Everything here is in its address and under its signature. */
export type Grant =
  | { op: "get"; key: string; expires: number; filename?: string; type?: string }
  | { op: "put"; key: string; expires: number; size: number; sha256?: string }
  | { op: "part"; key: string; expires: number; upload: string; n: number; size?: number };

export interface LinkSigner {
  sign(grant: Grant): Promise<string>;
  /** What a link allows, or null when it is changed, expired or not ours. */
  verify(url: URL): Promise<Grant | null>;
}

const FIELDS = {
  get: ["filename", "type"],
  put: ["size", "sha256"],
  part: ["upload", "n", "size"],
} as const;
const NUMBERS = new Set(["size", "n"]);

/** `origin` is where the Worker is reached. The secret is never used for anything but its own purpose. */
export function linkSigner(secret: string, origin: string): LinkSigner {
  const key = deriveKey(secret);
  // A failure surfaces from sign() and verify(), not as an unhandled rejection.
  key.catch(() => {});

  return {
    async sign(grant) {
      const params = new URLSearchParams({ op: grant.op, expires: String(grant.expires) });
      for (const field of FIELDS[grant.op]) {
        const value = (grant as Record<string, unknown>)[field];
        if (value !== undefined) params.set(field, String(value));
      }
      const mac = await crypto.subtle.sign("HMAC", await key, message(grant.key, params));
      params.set(
        "signature",
        new Uint8Array(mac).toBase64({ alphabet: "base64url", omitPadding: true }),
      );
      return `${origin}${LINKS_PATH}${encodeKey(grant.key)}?${params}`;
    },

    async verify(url) {
      if (!url.pathname.startsWith(LINKS_PATH)) return null;
      const op = url.searchParams.get("op") as Grant["op"];
      if (!Object.hasOwn(FIELDS, op ?? "")) return null;
      const names = [...url.searchParams.keys()];
      const allowed = new Set<string>(["op", "expires", "signature", ...FIELDS[op]]);
      if (new Set(names).size !== names.length || names.some((n) => !allowed.has(n))) return null;
      let objectKey: string;
      let signature: Uint8Array<ArrayBuffer>;
      try {
        objectKey = url.pathname
          .slice(LINKS_PATH.length)
          .split("/")
          .map(decodeURIComponent)
          .join("/");
        signature = Uint8Array.fromBase64(url.searchParams.get("signature") ?? "", {
          alphabet: "base64url",
        });
      } catch {
        return null;
      }
      const genuine = await crypto.subtle.verify(
        "HMAC",
        await key,
        signature,
        message(objectKey, url.searchParams),
      );
      if (!genuine) return null;
      const expires = Number(url.searchParams.get("expires"));
      if (!(expires * 1000 > Date.now())) return null;
      const grant: Record<string, unknown> = { op, key: objectKey, expires };
      for (const field of FIELDS[op]) {
        const value = url.searchParams.get(field);
        if (value !== null) grant[field] = NUMBERS.has(field) ? Number(value) : value;
      }
      return grant as Grant;
    },
  };
}

/** One way to write a grant down, so that no two grants share a signature. */
function message(key: string, params: URLSearchParams): Uint8Array<ArrayBuffer> {
  const fields = [...params].filter(([name]) => name !== "signature");
  fields.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return new TextEncoder().encode(JSON.stringify(["igloo-link-v1", key, fields]));
}

const encodeKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

async function deriveKey(secret: string): Promise<CryptoKey> {
  const encode = (text: string) => new TextEncoder().encode(text);
  const material = await crypto.subtle.importKey("raw", encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: encode("igloo/links/v1") },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}
