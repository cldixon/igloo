/**
 * The one-time code that claims a fresh instance. IGLOO_SETUP_CODE, or one made
 * at start and printed once in the log. It lives in memory only: restarting an
 * unclaimed instance prints a new one, so a lost log never locks anyone out.
 */
import { generateToken } from "@igloo/platform";
import type { Client } from "../client.ts";
import { createHash, timingSafeEqual } from "node:crypto";

/** For one caller. */
const MAX_ATTEMPTS = 10;
/**
 * For everyone together. Higher, so that a stranger guessing can't keep the
 * owner out, and still nowhere near enough to guess a code.
 */
const MAX_TOTAL = 100;
const WINDOW_MS = 10 * 60_000;

export class SetupCode {
  private readonly digest: Buffer;
  private failures: { at: number; client: Client }[] = [];
  /** Set when the code was made here, so it can be printed. */
  readonly generated?: string;

  constructor(configured?: string) {
    if (!configured) this.generated = generateToken(12);
    this.digest = sha256(configured ?? this.generated!);
  }

  /** `"limited"` after too many wrong codes; the limit lifts by itself. */
  check(attempt: string, client: Client = null): boolean | "limited" {
    const since = Date.now() - WINDOW_MS;
    this.failures = this.failures.filter(({ at }) => at > since);
    const mine = client === null ? 0 : this.failures.filter((f) => f.client === client).length;
    if (mine >= MAX_ATTEMPTS || this.failures.length >= MAX_TOTAL) return "limited";
    // Hashing first makes both sides one length, so the comparison takes one time.
    if (timingSafeEqual(this.digest, sha256(attempt.trim()))) return true;
    this.failures.push({ at: Date.now(), client });
    return false;
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();
