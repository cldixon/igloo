import { createHash, timingSafeEqual } from "node:crypto";

/** A new secret: 43 URL-safe characters for the default 32 bytes. */
export const generateToken = (bytes = 32): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

/** What is stored of a secret that is random already. Passwords need argon2id instead. */
export const hashToken = (token: string): string =>
  createHash("sha256").update(token).digest("base64url");

/** Whether two texts are the same, in a time that says nothing about where they differ. */
export const sameText = (a: string, b: string): boolean =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
