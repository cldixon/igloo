/**
 * Encryption for secrets kept in the database (AT Protocol sessions, the OAuth
 * signing key), so a copy of the database file alone is not enough to act as
 * its owner. AES-256-GCM, with a key derived from IGLOO_SECRET.
 */

/** `v1.` + base64url(12-byte nonce, ciphertext, 16-byte tag). */
const PREFIX = "v1.";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MIN_SECRET_LENGTH = 32;

export interface Sealer {
  seal(plaintext: string): Promise<string>;
  /** Throws SealedValueError if the value was changed or sealed with another secret. */
  open(sealed: string): Promise<string>;
}

export class SealedValueError extends Error {
  override readonly name = "SealedValueError";
}

/** Throws right away if the secret is too short to be one. */
export function sealer(secret: string): Sealer {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`IGLOO_SECRET must be at least ${MIN_SECRET_LENGTH} random characters`);
  }
  const key = deriveKey(secret);
  // A failure surfaces from seal() and open(), not as an unhandled rejection.
  key.catch(() => {});

  return {
    async seal(plaintext) {
      const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce },
        await key,
        new TextEncoder().encode(plaintext),
      );
      const bytes = new Uint8Array(NONCE_BYTES + ciphertext.byteLength);
      bytes.set(nonce);
      bytes.set(new Uint8Array(ciphertext), NONCE_BYTES);
      return PREFIX + bytes.toBase64({ alphabet: "base64url", omitPadding: true });
    },
    async open(sealed) {
      if (!isSealed(sealed)) throw new SealedValueError("Not a sealed value");
      const cryptoKey = await key;
      try {
        const bytes = Uint8Array.fromBase64(sealed.slice(PREFIX.length), {
          alphabet: "base64url",
          lastChunkHandling: "loose",
        });
        if (bytes.length < NONCE_BYTES + TAG_BYTES) throw new Error("too short");
        const plaintext = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.subarray(0, NONCE_BYTES) },
          cryptoKey,
          bytes.subarray(NONCE_BYTES),
        );
        return new TextDecoder().decode(plaintext);
      } catch {
        throw new SealedValueError(
          "Couldn't open a sealed value: it was changed, or IGLOO_SECRET is not the one that sealed it",
        );
      }
    },
  };
}

export function isSealed(value: string): boolean {
  return value.startsWith(PREFIX);
}

/** Seal when there is a sealer; otherwise store as is. */
export async function sealWith(sealer: Sealer | undefined, plaintext: string): Promise<string> {
  return sealer ? sealer.seal(plaintext) : plaintext;
}

/** Read a stored value that may predate encryption. Only for values that never start with "v1.". */
export async function openWith(sealer: Sealer | undefined, stored: string): Promise<string> {
  if (!isSealed(stored)) return stored;
  if (!sealer) throw new SealedValueError("This value is encrypted; set IGLOO_SECRET to read it");
  return sealer.open(stored);
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  const encode = (text: string) => new TextEncoder().encode(text);
  const material = await crypto.subtle.importKey("raw", encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: encode("igloo/sealer/v1") },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
